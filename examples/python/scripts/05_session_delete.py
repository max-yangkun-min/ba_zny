#!/usr/bin/env python3
"""Delete a session (destructive)."""

import asyncio
import os

from _env import load_client, session_id_from_env


async def main() -> None:
    if os.environ.get("CONFIRM_DELETE") != "1":
        raise SystemExit("Set CONFIRM_DELETE=1 to run this script")
    session_id = session_id_from_env()
    async with await load_client() as client:
        print(await client.delete_session(session_id))


if __name__ == "__main__":
    asyncio.run(main())
