#!/usr/bin/env python3
"""List sessions."""

from _env import load_client


def main() -> None:
    client = load_client()
    sessions = client.list_sessions()
    print(f"count={len(sessions)}")
    for item in sessions[:20]:
        print(item.get("id"), item.get("intent", "")[:40])


if __name__ == "__main__":
    main()
