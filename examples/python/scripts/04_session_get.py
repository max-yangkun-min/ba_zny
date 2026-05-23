#!/usr/bin/env python3
"""Get session detail."""

import asyncio

from _env import load_client, session_id_from_env


async def main() -> None:
    session_id = session_id_from_env()
    async with await load_client() as client:
        session = await client.get_session(session_id)
    print(session.raw)


if __name__ == "__main__":
    asyncio.run(main())
