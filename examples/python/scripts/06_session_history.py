#!/usr/bin/env python3
"""Fetch session history tree."""

from _env import load_client, session_id_from_env


def main() -> None:
    client = load_client()
    session_id = session_id_from_env()
    history = client.get_history(session_id)
    nodes = history.get("nodes", [])
    print(f"nodes={len(nodes)} active_branch={history.get('active_branch')}")


if __name__ == "__main__":
    main()
