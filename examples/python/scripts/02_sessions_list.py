#!/usr/bin/env python3
"""List sessions."""

import asyncio

from _env import load_client


async def main() -> None:
    async with await load_client() as client:
        sessions = await client.list_sessions()
    print(f"count={len(sessions)}")
    for item in sessions[:20]:
        print(item.id, item.intent[:40])


if __name__ == "__main__":
    asyncio.run(main())
