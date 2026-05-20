#!/usr/bin/env python3
"""Health check against Blade Agent."""

from _env import load_client


def main() -> None:
    client = load_client()
    print(client.health())


if __name__ == "__main__":
    main()
