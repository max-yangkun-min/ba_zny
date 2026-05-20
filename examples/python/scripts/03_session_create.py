#!/usr/bin/env python3
"""Create a session and print session_id for other scripts / react-sdk-example."""

from _env import load_client


def main() -> None:
    client = load_client()
    result = client.create_session(intent="AgentKit python example")
    session_id = result.get("session_id")
    print("session_id=", session_id)
    print("Export for other scripts:")
    print(f"  SESSION_ID={session_id}")


if __name__ == "__main__":
    main()
