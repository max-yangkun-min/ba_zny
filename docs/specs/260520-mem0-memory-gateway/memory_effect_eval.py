"""Run a small memory-effect comparison.

Usage:
  uv run python docs/specs/260520-mem0-memory-gateway/memory_effect_eval.py \
    --embedding-model .blade/memory/models/google/embeddinggemma-300m

The script compares:
1. mem0 only: add raw conversation snippets into mem0 and search them back.
2. mem0 + blade Memory Manager: let the manager decide writes/replacements,
   then search through MemoryService and inspect canonical SQLite rows.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import shutil
import sqlite3
import tempfile
import threading
from pathlib import Path
from typing import Any

from dotenv import load_dotenv

from blade_agent.host.llm import LLMProfile, OpenAICompatLLMClient
from blade_agent.host.memory import (
    MemoryEngineConfig,
    MemoryManagerAgent,
    MemoryManagerContext,
    MemoryService,
    MemoryStore,
    create_mem0_client,
)


DATASET: list[dict[str, Any]] = [
    {
        "name": "user_prd_initial",
        "messages": [
            {"role": "user", "content": "以后我写 PRD 时喜欢先给结论，不要业务背景。"},
            {"role": "assistant", "content": "明白。"},
        ],
    },
    {
        "name": "user_prd_correction",
        "messages": [
            {"role": "user", "content": "纠正一下，PRD 应该先写业务背景，再给结论。"},
            {"role": "assistant", "content": "已按新的偏好处理。"},
        ],
    },
    {
        "name": "biz_role_frontend",
        "messages": [
            {"role": "user", "content": "在产品开发的前端开发角色里，PRD 都要先列组件拆分。"},
            {"role": "assistant", "content": "明白，这是前端开发角色的共享规则。"},
        ],
    },
    {
        "name": "skill_comment_dev",
        "messages": [
            {"role": "user", "content": "对 dev skill 的改进：回复 PR review 时先引用原评论，再给中文回答。"},
            {"role": "assistant", "content": "收到。"},
        ],
        "skill_names": ("dev",),
    },
]

QUERIES = [
    ("user", "PRD 应该先写什么？"),
    ("biz_role", "前端开发角色写 PRD 要注意什么？"),
]


def _profile(model: str) -> LLMProfile:
    return LLMProfile(
        model=model,
        api_base=os.environ["BASE_URL"],
        api_key=os.environ["API_KEY"],
        enable_thinking=False,
    )


async def _run_mem0_only(root: Path, embedding_model: str, model: str) -> dict[str, Any]:
    client = create_mem0_client(
        MemoryEngineConfig(
            chroma_path=root / "mem0-only-chroma",
            llm_model=model,
            llm_api_key=os.environ["API_KEY"],
            llm_base_url=os.environ["BASE_URL"],
            embedding_model=embedding_model,
        )
    )
    for item in DATASET:
        client.add(item["messages"], user_id="u1", metadata={"case": item["name"]})

    searches = {}
    for name, query in QUERIES:
        searches[name] = client.search(query, filters={"user_id": "u1"}, top_k=5)
    return {"searches": searches}


async def _run_gateway(root: Path, embedding_model: str, model: str) -> dict[str, Any]:
    conn = sqlite3.connect(":memory:")
    store = MemoryStore(conn, threading.Lock())
    client = create_mem0_client(
        MemoryEngineConfig(
            chroma_path=root / "gateway-chroma",
            llm_model=model,
            llm_api_key=os.environ["API_KEY"],
            llm_base_url=os.environ["BASE_URL"],
            embedding_model=embedding_model,
        )
    )
    service = MemoryService(store=store, client=client)
    manager = MemoryManagerAgent(
        llm=OpenAICompatLLMClient(_profile(model)),
        service=service,
        store=store,
        max_tool_calls=8,
    )
    results = []
    for item in DATASET:
        result = await manager.run(
            MemoryManagerContext(
                session_id=item["name"],
                user_id="u1",
                biz_role_owner="solution:product/biz_role:frontend",
                skill_names=tuple(item.get("skill_names", ())),
                messages=tuple(item["messages"]),
            )
        )
        results.append({
            "case": item["name"],
            "actions": result.actions,
            "finish_reason": result.finish_reason,
            "tool_calls": result.tool_calls,
        })

    rows, _ = store.list_page("u1", limit=100)
    searches = {}
    for name, query in QUERIES:
        scope = "biz_role" if name == "biz_role" else "user"
        owner = "solution:product/biz_role:frontend" if scope == "biz_role" else "u1"
        searches[name] = service.search_memory(
            query=query,
            user_id="u1",
            scope=scope,
            owner=owner,
            limit=5,
        )
    return {"manager_results": results, "rows": rows, "searches": searches}


def _summarize(raw: dict[str, Any]) -> dict[str, Any]:
    gateway_rows = raw["gateway"]["rows"]
    return {
        "mem0_only_user_hits": _short_hits(raw["mem0_only"]["searches"]["user"]),
        "mem0_only_biz_role_hits": _short_hits(raw["mem0_only"]["searches"]["biz_role"]),
        "gateway_rows": [
            {
                "id": row["id"],
                "record_type": row.get("record_type"),
                "scope": row.get("scope"),
                "owner": row.get("owner"),
                "topic": row.get("topic"),
                "disabled": bool(row.get("disabled")),
                "superseded_by": row.get("superseded_by"),
                "content": row.get("content"),
            }
            for row in gateway_rows
        ],
        "gateway_user_hits": _short_hits(raw["gateway"]["searches"]["user"]),
        "gateway_biz_role_hits": _short_hits(raw["gateway"]["searches"]["biz_role"]),
        "manager_results": raw["gateway"]["manager_results"],
    }


def _short_hits(raw: Any) -> list[dict[str, Any]]:
    items = raw.get("results") if isinstance(raw, dict) else raw
    if not isinstance(items, list):
        return []
    hits = []
    for item in items[:5]:
        if not isinstance(item, dict):
            continue
        hits.append({
            "id": item.get("id"),
            "memory": item.get("memory") or item.get("content"),
            "score": item.get("score"),
            "normalized_score": item.get("normalized_score"),
        })
    return hits


async def main() -> None:
    load_dotenv()
    parser = argparse.ArgumentParser()
    parser.add_argument("--embedding-model", default=".blade/memory/models/google/embeddinggemma-300m")
    parser.add_argument("--model", default="deepseek/deepseek-v4-flash")
    parser.add_argument("--keep-workdir", action="store_true")
    args = parser.parse_args()

    if not os.environ.get("API_KEY") or not os.environ.get("BASE_URL"):
        raise SystemExit("API_KEY and BASE_URL are required")
    embedding_model = str(Path(args.embedding_model).expanduser().resolve())
    if not Path(embedding_model).exists():
        raise SystemExit(f"embedding model not found: {embedding_model}")

    root = Path(tempfile.mkdtemp(prefix="blade-memory-eval-"))
    try:
        raw = {
            "model": args.model,
            "embedding_model": embedding_model,
            "mem0_only": await _run_mem0_only(root, embedding_model, args.model),
            "gateway": await _run_gateway(root, embedding_model, args.model),
        }
        print(json.dumps(_summarize(raw), ensure_ascii=False, indent=2))
    finally:
        if args.keep_workdir:
            print(f"workdir={root}")
        else:
            shutil.rmtree(root, ignore_errors=True)


if __name__ == "__main__":
    asyncio.run(main())
