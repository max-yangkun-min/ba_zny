#!/usr/bin/env python3
"""Subscribe to session events through the Blade Agent SDK."""

from __future__ import annotations

import argparse
import asyncio

from _env import load_client, session_id_from_env


async def main() -> None:
    parser = argparse.ArgumentParser(description="Subscribe to Blade Agent session events")
    parser.add_argument("--seconds", type=float, default=10.0, help="Seconds to listen")
    args = parser.parse_args()

    session_id = session_id_from_env()
    async with await load_client() as client:
        async with client.subscribe(session_id) as stream:
            print(f"subscribed session={session_id}")
            try:
                async with asyncio.timeout(args.seconds):
                    async for event in stream:
                        print(event.kind, event.raw)
            except TimeoutError:
                print("subscription timeout")


if __name__ == "__main__":
    asyncio.run(main())
