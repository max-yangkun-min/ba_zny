#!/usr/bin/env python3
"""Health check against Blade Agent."""

import asyncio

from _env import load_client


async def main() -> None:
    async with await load_client() as client:
        print(await client.health())


if __name__ == "__main__":
    asyncio.run(main())
