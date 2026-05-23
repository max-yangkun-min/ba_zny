#!/usr/bin/env python3
"""List session checkpoints."""

import asyncio

from _env import load_client, session_id_from_env


async def main() -> None:
    session_id = session_id_from_env()
    async with await load_client() as client:
        checkpoints = await client.get_checkpoints(session_id)
    print(f"checkpoints={len(checkpoints.items)} leaf_id={checkpoints.raw.get('leaf_id')}")


if __name__ == "__main__":
    asyncio.run(main())
