#!/usr/bin/env python3
"""Get session detail."""

from _env import load_client, session_id_from_env


def main() -> None:
    client = load_client()
    session_id = session_id_from_env()
    print(client.get_session(session_id))


if __name__ == "__main__":
    main()
