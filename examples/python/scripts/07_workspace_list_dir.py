#!/usr/bin/env python3
"""List workspace directory entries."""

import asyncio

from _env import load_client, session_id_from_env


async def main() -> None:
    session_id = session_id_from_env()
    async with await load_client() as client:
        entries = await client.list_dir(session_id, ".")
    print(f"entries={len(entries)}")
    for entry in entries[:30]:
        kind = "dir" if entry.is_dir else "file"
        print(kind, entry.path or entry.name)


if __name__ == "__main__":
    asyncio.run(main())
