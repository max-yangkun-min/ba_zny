#!/usr/bin/env python3
"""End-to-end demo: create session, chat, print final reply, cleanup."""

from __future__ import annotations

import asyncio
import os
from typing import Any

from blade_agent_kit import BladeAgentClient


def extract_text_blocks(blocks: Any) -> str:
    """从 turn 的 blocks 数组提取 type='text' 的 content（assistant 最终回复）。"""
    if not isinstance(blocks, list):
        return ""
    parts = [b.get("content", "") for b in blocks if isinstance(b, dict) and b.get("type") == "text"]
    return "".join(p for p in parts if isinstance(p, str))


async def main() -> None:
    base_url = os.environ.get("BLADE_AGENT_URL", "http://127.0.0.1:8020")
    token = os.environ["BLADE_AGENT_TOKEN"]
    final_reply = ""

    async with BladeAgentClient(base_url, token=token) as client:
        session = await client.create_session(intent="AgentKit quickstart")
        print(f"created session: {session.id}")
        try:
            async for event in client.chat(session.id, message="用一句话介绍你自己"):
                if event.kind == "turn:end" and event.raw.get("role") == "assistant":
                    text = extract_text_blocks(event.raw.get("blocks"))
                    if text:
                        final_reply = text
                elif event.kind == "chat:end":
                    print(f"done: {event.status or 'ok'}")
        finally:
            await client.delete_session(session.id)
            print(f"deleted session: {session.id}")

    print(f"\n=== final reply ===\n{final_reply.strip()}")


if __name__ == "__main__":
    asyncio.run(main())
