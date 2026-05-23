#!/usr/bin/env python3
"""Fetch session history tree."""

import asyncio

from _env import load_client, session_id_from_env


async def main() -> None:
    session_id = session_id_from_env()
    async with await load_client() as client:
        history = await client.get_history(session_id)
    print(f"nodes={len(history.nodes)} active_branch={history.raw.get('active_branch')}")


if __name__ == "__main__":
    asyncio.run(main())
