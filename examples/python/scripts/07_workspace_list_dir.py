#!/usr/bin/env python3
"""List workspace directory entries."""

from _env import load_client, session_id_from_env


def main() -> None:
    client = load_client()
    session_id = session_id_from_env()
    entries = client.list_dir(session_id, ".")
    print(f"entries={len(entries)}")
    for entry in entries[:30]:
        kind = "dir" if entry.get("is_dir") else "file"
        print(kind, entry.get("path") or entry.get("name"))


if __name__ == "__main__":
    main()
