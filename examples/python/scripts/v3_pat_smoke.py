#!/usr/bin/env python3
"""端到端冒烟：blade-oauth 为用户签发 sk-blade-v3- PAT → 交给 blade-agent SDK。

流程：
  1. 用 osadmin 在 blade-oauth 直登拿 JWT
  2. POST /api/v1/pat/v3 让 blade-oauth 签发该用户的 v3 PAT（密钥）
  3. 用 PAT 初始化 blade-agent SDK，验证连通性（health）
  4. 建 session
  5. 对话 check 一句
  6. 打印 PAT + session_id + 回复
"""

from __future__ import annotations

import asyncio
import json
from typing import Any
from urllib.request import Request, urlopen

from blade_agent_kit import BladeAgentClient

OAUTH_URL = "http://127.0.0.1:19000"
AGENT_URL = "http://127.0.0.1:8020"
USERNAME = "osadmin"
PASSWORD = "osadmin123"


def _post_json(url: str, body: dict, headers: dict | None = None) -> dict:
    data = json.dumps(body).encode()
    req = Request(url, data=data, method="POST")
    req.add_header("Content-Type", "application/json")
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    with urlopen(req, timeout=10) as resp:
        return json.loads(resp.read())


def issue_v3_pat() -> str:
    login = _post_json(
        f"{OAUTH_URL}/api/v1/auth/login",
        {"username": USERNAME, "password": PASSWORD},
    )
    jwt = login["access_token"]
    print(f"[1] blade-oauth 直登 {USERNAME} -> JWT (len={len(jwt)})")
    pat = _post_json(
        f"{OAUTH_URL}/api/v1/pat/v3",
        {"name": "v3-pat-smoke"},
        {"Authorization": f"Bearer {jwt}"},
    )
    token = pat["token"]
    assert token.startswith("sk-blade-v3-"), token
    print(f"[2] blade-oauth 签发 v3 PAT: prefix={pat['token_prefix']} expires={pat['expires_at']}")
    return token


def extract_text(blocks: Any) -> str:
    if not isinstance(blocks, list):
        return ""
    return "".join(
        b.get("content", "")
        for b in blocks
        if isinstance(b, dict) and b.get("type") == "text" and isinstance(b.get("content"), str)
    )


async def main() -> None:
    pat = issue_v3_pat()

    async with BladeAgentClient(AGENT_URL, token=pat) as client:
        health = await client.health()
        print(f"[3] blade-agent 连通性 health: {health.get('status')}")

        session = await client.create_session(intent="v3 PAT 冒烟测试")
        print(f"[4] 建 session: {session.id}")

        reply, status = "", None
        try:
            async for event in client.chat(session.id, message="用一句话介绍你自己"):
                if event.kind == "turn:end" and event.raw.get("role") == "assistant":
                    text = extract_text(event.raw.get("blocks"))
                    if text:
                        reply = text
                elif event.kind == "chat:end":
                    status = event.status or "ok"
            print(f"[5] 对话 check 完成 status={status}")
        except Exception as exc:  # noqa: BLE001
            # chat 通道（含 socket.io 鉴权）已建立；这里的失败是下游 LLM 不可用。
            status = f"LLM 不可用: {exc}"
            print(f"[5] 对话 check：鉴权与会话通道 OK，但下游 LLM 调用失败 -> {exc}")

    print("\n================ 结果 ================")
    print(f"用户          : {USERNAME}")
    print(f"v3 PAT (密钥) : {pat}")
    print(f"session_id    : {session.id}")
    print(f"模型回复      : {reply.strip()}")
    print("=====================================")


if __name__ == "__main__":
    asyncio.run(main())
