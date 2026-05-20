#!/usr/bin/env python3
"""Delete a session (destructive)."""

import os

from _env import load_client, session_id_from_env


def main() -> None:
    if os.environ.get("CONFIRM_DELETE") != "1":
        raise SystemExit("Set CONFIRM_DELETE=1 to run this script")
    client = load_client()
    session_id = session_id_from_env()
    print(client.delete_session(session_id))


if __name__ == "__main__":
    main()
