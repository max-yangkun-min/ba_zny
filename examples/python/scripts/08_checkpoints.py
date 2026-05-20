#!/usr/bin/env python3
"""List session checkpoints."""

from _env import load_client, session_id_from_env


def main() -> None:
    client = load_client()
    session_id = session_id_from_env()
    tree = client.get_checkpoints(session_id)
    nodes = tree.get("nodes", [])
    print(f"checkpoints={len(nodes)} leaf_id={tree.get('leaf_id')}")


if __name__ == "__main__":
    main()
