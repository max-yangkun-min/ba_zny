#!/usr/bin/env python3
"""Create a session and print session_id for other scripts / react-sdk-example."""

import asyncio

from _env import load_client


async def main() -> None:
    async with await load_client() as client:
        session = await client.create_session(intent="AgentKit python example")
    print("session_id=", session.id)
    print("Export for other scripts:")
    print(f"  SESSION_ID={session.id}")


if __name__ == "__main__":
    asyncio.run(main())
