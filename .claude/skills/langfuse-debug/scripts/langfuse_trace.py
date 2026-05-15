#!/usr/bin/env python3
"""Summarize local Langfuse traces for blade-agent debugging."""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any


def _host_from_env_file(env_path: str | None) -> str | None:
    if not env_path:
        return None
    path = Path(env_path)
    if not path.exists():
        return None
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        if key.strip() not in {"LANGFUSE_HOST", "LANGFUSE_BASE_URL"}:
            continue
        return value.strip().strip("'\"") or None
    return None


def _default_host(env_path: str | None) -> str | None:
    return (
        os.environ.get("LANGFUSE_HOST")
        or os.environ.get("LANGFUSE_BASE_URL")
        or _host_from_env_file(env_path)
    )


def _run_langfuse(args: list[str], *, host: str | None, env_path: str | None) -> dict[str, Any]:
    cmd = ["langfuse"]
    if host:
        cmd.extend(["--host", host])
    if env_path:
        cmd.extend(["--env", env_path])
    cmd.extend(args)
    cmd.append("--json")
    proc = subprocess.run(cmd, text=True, capture_output=True, check=False)
    if proc.returncode != 0:
        message = proc.stderr.strip() or proc.stdout.strip()
        raise SystemExit(f"langfuse failed: {' '.join(cmd)}\n{message}")
    try:
        payload = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise SystemExit(f"langfuse returned non-JSON output:\n{proc.stdout[:2000]}") from exc
    if payload.get("ok") is False:
        raise SystemExit(json.dumps(payload, ensure_ascii=False, indent=2))
    return payload.get("body", payload)


def _trace_rows(*, host: str | None, env_path: str | None, limit: int) -> list[dict[str, Any]]:
    if limit <= 0:
        return []
    page_size = min(limit, 100)
    rows: list[dict[str, Any]] = []
    page = 1
    while len(rows) < limit:
        body = _run_langfuse(
            [
                "api",
                "traces",
                "list",
                "--limit",
                str(page_size),
                "--page",
                str(page),
                "--order-by",
                "timestamp.desc",
                "--fields",
                "core,observations,io,metrics",
            ],
            host=host,
            env_path=env_path,
        )
        batch = list(body.get("data") or [])
        rows.extend(batch)
        meta = body.get("meta") or {}
        total_pages = int(meta.get("totalPages") or page)
        if not batch or page >= total_pages:
            break
        page += 1
    return rows[:limit]


def _observations(trace_id: str, *, host: str | None, env_path: str | None, limit: int) -> list[dict[str, Any]]:
    page_size = min(limit, 100)
    rows: list[dict[str, Any]] = []
    page = 1
    while len(rows) < limit:
        body = _run_langfuse(
            [
                "api",
                "legacy-observations-v1s",
                "list",
                "--trace-id",
                trace_id,
                "--limit",
                str(page_size),
                "--page",
                str(page),
            ],
            host=host,
            env_path=env_path,
        )
        batch = list(body.get("data") or [])
        rows.extend(batch)
        meta = body.get("meta") or {}
        total_pages = int(meta.get("totalPages") or page)
        if not batch or page >= total_pages:
            break
        page += 1
    return rows[:limit]


def _preview(value: Any, limit: int = 180) -> str:
    if value is None:
        return ""
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    text = " ".join(text.split())
    return text if len(text) <= limit else text[: limit - 1] + "…"


def _trace_summary(trace: dict[str, Any]) -> dict[str, Any]:
    metadata = trace.get("metadata") or {}
    trace_input = trace.get("input") or {}
    return {
        "trace_id": trace.get("id"),
        "timestamp": trace.get("timestamp"),
        "name": trace.get("name"),
        "project_id": trace.get("projectId"),
        "session_id": trace_input.get("session_id") or trace.get("sessionId"),
        "chat_run_id": trace_input.get("chat_run_id"),
        "status": metadata.get("status"),
        "model": metadata.get("model"),
        "latency_s": trace.get("latency"),
        "obs": len(trace.get("observations") or []),
    }


def _print_json(value: Any) -> None:
    print(json.dumps(value, ensure_ascii=False, indent=2))


def cmd_list(args: argparse.Namespace) -> None:
    rows = [_trace_summary(t) for t in _trace_rows(host=args.host, env_path=args.env, limit=args.limit)]
    rows.sort(key=lambda row: (row["obs"] or 0, row["latency_s"] or 0), reverse=True)
    _print_json(rows[: args.top])


def _tree_lines(observations: list[dict[str, Any]]) -> list[str]:
    by_parent: dict[str | None, list[dict[str, Any]]] = defaultdict(list)
    by_id = {str(o.get("id")): o for o in observations}
    for obs in observations:
        parent = obs.get("parentObservationId")
        by_parent[str(parent) if parent else None].append(obs)
    for children in by_parent.values():
        children.sort(key=lambda o: str(o.get("startTime") or ""))

    roots = by_parent.get(None) or [
        obs
        for obs in observations
        if obs.get("parentObservationId") and str(obs.get("parentObservationId")) not in by_id
    ]
    roots.sort(key=lambda o: str(o.get("startTime") or ""))

    lines: list[str] = []

    def walk(obs: dict[str, Any], depth: int) -> None:
        metadata = obs.get("metadata") or {}
        bits = [
            "  " * depth + f"- {obs.get('name')} [{obs.get('type')}]",
            f"id={obs.get('id')}",
        ]
        if metadata.get("loop_name"):
            bits.append(f"loop={metadata.get('loop_name')}")
        if metadata.get("status"):
            bits.append(f"status={metadata.get('status')}")
        if obs.get("level") and obs.get("level") != "DEFAULT":
            bits.append(f"level={obs.get('level')}")
        if obs.get("latency") is not None:
            bits.append(f"latency={obs.get('latency')}s")
        lines.append(" ".join(bits))
        for child in by_parent.get(str(obs.get("id")), []):
            walk(child, depth + 1)

    for root in roots:
        walk(root, 0)
    return lines


def cmd_trace(args: argparse.Namespace) -> None:
    all_traces = _trace_rows(host=args.host, env_path=args.env, limit=args.search_limit)
    trace = next((t for t in all_traces if t.get("id") == args.trace_id), None)
    observations = _observations(args.trace_id, host=args.host, env_path=args.env, limit=args.obs_limit)

    loops = Counter((o.get("metadata") or {}).get("loop_name") or "<none>" for o in observations)
    names = Counter(str(o.get("name") or "") for o in observations)
    types = Counter(str(o.get("type") or "") for o in observations)
    errors = [
        {
            "id": o.get("id"),
            "name": o.get("name"),
            "level": o.get("level"),
            "statusMessage": o.get("statusMessage"),
            "output": _preview(o.get("output")),
        }
        for o in observations
        if o.get("level") == "ERROR" or o.get("statusMessage")
    ]
    generations = [
        {
            "id": o.get("id"),
            "name": o.get("name"),
            "model": o.get("model"),
            "loop": (o.get("metadata") or {}).get("loop_name"),
            "input": _preview(o.get("input")),
            "output": _preview(o.get("output")),
        }
        for o in observations
        if o.get("type") == "GENERATION"
    ]
    tools = [
        {
            "id": o.get("id"),
            "name": o.get("name"),
            "loop": (o.get("metadata") or {}).get("loop_name"),
            "input": _preview(o.get("input")),
            "output": _preview(o.get("output")),
        }
        for o in observations
        if str(o.get("name") or "").startswith("tool:")
    ]
    result = {
        "trace": _trace_summary(trace or {"id": args.trace_id, "observations": observations}),
        "counts": {
            "observations": len(observations),
            "types": dict(types),
            "top_names": names.most_common(20),
            "loops": dict(loops),
        },
        "errors": errors[:20],
        "tree": _tree_lines(observations)[: args.tree_lines],
        "generation_previews": generations[: args.preview_limit],
        "tool_previews": tools[: args.preview_limit],
    }
    _print_json(result)


def cmd_session(args: argparse.Namespace) -> None:
    rows = [_trace_summary(t) for t in _trace_rows(host=args.host, env_path=args.env, limit=args.limit)]
    matches = [row for row in rows if row.get("session_id") == args.session_id]
    matches.sort(key=lambda row: str(row.get("timestamp") or ""))
    _print_json(matches)


def _role_counts(messages: list[dict[str, Any]]) -> dict[str, int]:
    return dict(Counter(str(message.get("role") or "") for message in messages))


def _generation_context_row(index: int, observation: dict[str, Any]) -> dict[str, Any]:
    payload = observation.get("input") or {}
    messages = payload.get("messages") if isinstance(payload, dict) else []
    if not isinstance(messages, list):
        messages = []
    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    loop_name = (observation.get("metadata") or {}).get("loop_name") or "<none>"
    first_user = next(
        (message.get("content") for message in messages if message.get("role") == "user"),
        "",
    )
    return {
        "index": index,
        "id": observation.get("id"),
        "name": observation.get("name"),
        "loop": loop_name,
        "chars": len(text),
        "messages": len(messages),
        "roles": _role_counts(messages),
        "tools": len(payload.get("tools") or []) if isinstance(payload, dict) else 0,
        "has_child_instruction": "子智能体" in text,
        "has_parent_digest": "<parent-agent-history-digest>" in text,
        "has_compaction_summary": "<compaction-summary>" in text or "历史压缩归档" in text,
        "first_user_preview": _preview(first_user, 260),
        "output_preview": _preview(observation.get("output"), 260),
    }


def _loop_context_summary(loop: str, rows: list[dict[str, Any]]) -> dict[str, Any]:
    first = rows[0]
    last = rows[-1]
    return {
        "loop": loop,
        "generations": len(rows),
        "first": {
            "id": first["id"],
            "chars": first["chars"],
            "messages": first["messages"],
            "roles": first["roles"],
            "has_parent_digest": first["has_parent_digest"],
            "has_child_instruction": first["has_child_instruction"],
            "has_compaction_summary": first["has_compaction_summary"],
            "first_user_preview": first["first_user_preview"],
        },
        "last": {
            "id": last["id"],
            "chars": last["chars"],
            "messages": last["messages"],
            "roles": last["roles"],
            "has_compaction_summary": last["has_compaction_summary"],
            "output_preview": last["output_preview"],
        },
        "growth": {
            "chars_delta": last["chars"] - first["chars"],
            "messages_delta": last["messages"] - first["messages"],
            "chars_ratio": round(last["chars"] / first["chars"], 2) if first["chars"] else None,
        },
    }


def cmd_context(args: argparse.Namespace) -> None:
    all_traces = _trace_rows(host=args.host, env_path=args.env, limit=args.search_limit)
    trace = next((t for t in all_traces if t.get("id") == args.trace_id), None)
    observations = _observations(args.trace_id, host=args.host, env_path=args.env, limit=args.obs_limit)
    generations = [
        _generation_context_row(index, observation)
        for index, observation in enumerate(
            sorted(
                (o for o in observations if o.get("type") == "GENERATION"),
                key=lambda o: str(o.get("startTime") or ""),
            ),
            start=1,
        )
    ]
    by_loop: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for row in generations:
        by_loop[row["loop"]].append(row)

    loop_summaries = [
        _loop_context_summary(loop, rows)
        for loop, rows in sorted(
            by_loop.items(),
            key=lambda item: (item[0] != "root", item[0]),
        )
    ]
    fork_spans = [
        {
            "id": observation.get("id"),
            "loop": (observation.get("metadata") or {}).get("loop_name"),
            "input": observation.get("input"),
            "output_preview": _preview(observation.get("output"), 500),
        }
        for observation in sorted(observations, key=lambda o: str(o.get("startTime") or ""))
        if str(observation.get("name") or "").startswith("tool:fork:Agent")
    ]
    suspicious = []
    for summary in loop_summaries:
        first = summary["first"]
        last = summary["last"]
        if summary["loop"] == "root" and last["chars"] >= args.warn_chars and not by_loop.keys() - {"root", "<none>"}:
            suspicious.append(
                {
                    "kind": "root_context_overgrown_without_child_loops",
                    "loop": summary["loop"],
                    "last_chars": last["chars"],
                    "last_messages": last["messages"],
                }
            )
        if summary["loop"].startswith("agent:") and last["chars"] >= args.warn_chars:
            suspicious.append(
                {
                    "kind": "child_context_overgrown",
                    "loop": summary["loop"],
                    "last_chars": last["chars"],
                    "last_messages": last["messages"],
                    "has_parent_digest": first["has_parent_digest"],
                }
            )
        if summary["loop"].startswith("agent:") and not first["has_parent_digest"]:
            suspicious.append(
                {
                    "kind": "child_missing_parent_digest",
                    "loop": summary["loop"],
                    "first_chars": first["chars"],
                }
            )

    _print_json(
        {
            "trace": _trace_summary(trace or {"id": args.trace_id, "observations": observations}),
            "totals": {
                "observations": len(observations),
                "generations": len(generations),
                "loops": len(loop_summaries),
                "max_generation_chars": max((row["chars"] for row in generations), default=0),
                "max_generation_messages": max((row["messages"] for row in generations), default=0),
            },
            "loop_summaries": loop_summaries,
            "fork_spans": fork_spans,
            "suspicious": suspicious,
        }
    )


def build_parser() -> argparse.ArgumentParser:
    default_env = ".env" if Path(".env").exists() else None
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--host",
        default=_default_host(default_env),
    )
    parser.add_argument("--env", default=default_env)
    sub = parser.add_subparsers(dest="command", required=True)

    list_parser = sub.add_parser("list", help="List recent traces sorted by observation count.")
    list_parser.add_argument("--limit", type=int, default=100)
    list_parser.add_argument("--top", type=int, default=20)
    list_parser.set_defaults(func=cmd_list)

    trace_parser = sub.add_parser("trace", help="Summarize one trace.")
    trace_parser.add_argument("trace_id")
    trace_parser.add_argument("--search-limit", type=int, default=100)
    trace_parser.add_argument("--obs-limit", type=int, default=1000)
    trace_parser.add_argument("--tree-lines", type=int, default=160)
    trace_parser.add_argument("--preview-limit", type=int, default=20)
    trace_parser.set_defaults(func=cmd_trace)

    session_parser = sub.add_parser("session", help="List traces for a blade-agent session id.")
    session_parser.add_argument("session_id")
    session_parser.add_argument("--limit", type=int, default=100)
    session_parser.set_defaults(func=cmd_session)

    context_parser = sub.add_parser("context", help="Audit LLM context growth and child-agent handoff shape.")
    context_parser.add_argument("trace_id")
    context_parser.add_argument("--search-limit", type=int, default=100)
    context_parser.add_argument("--obs-limit", type=int, default=1000)
    context_parser.add_argument("--warn-chars", type=int, default=100_000)
    context_parser.set_defaults(func=cmd_context)
    return parser


def main() -> None:
    parser = build_parser()
    args = parser.parse_args()
    try:
        args.func(args)
    except KeyboardInterrupt:
        sys.exit(130)


if __name__ == "__main__":
    main()
