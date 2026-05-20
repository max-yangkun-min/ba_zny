#!/usr/bin/env python3
"""
Subscribe to Socket.IO events for a session (contract example).

Uses python-socketio directly — not part of official blade-agent-kit PyPI API yet.
"""

from __future__ import annotations

import os
import sys

from _env import session_id_from_env

try:
    import socketio
except ImportError:
    raise SystemExit("Install: uv pip install 'python-socketio[client]'") from None


def main() -> None:
    base_url = os.environ.get("BLADE_AGENT_URL", "http://127.0.0.1:8020").rstrip("/")
    token = os.environ.get("BLADE_AGENT_TOKEN", "").strip()
    session_id = session_id_from_env()

    if not token:
        raise SystemExit("Set BLADE_AGENT_TOKEN")

    sio = socketio.Client()

    @sio.on("connect")
    def on_connect() -> None:
        print("connected")
        sio.emit("session:subscribe", {"session_id": session_id})

    @sio.on("turn:patch")
    def on_turn_patch(data: dict) -> None:
        print("turn:patch", data.get("session_id"), len(str(data)))

    @sio.on("workspace:files_changed")
    def on_files_changed(data: dict) -> None:
        print("workspace:files_changed", data)

    @sio.on("task:updated")
    def on_task_updated(data: dict) -> None:
        print("task:updated", data)

    @sio.on("disconnect")
    def on_disconnect() -> None:
        print("disconnected")

    print(f"Connecting to {base_url} session={session_id} (Ctrl+C to exit)")
    sio.connect(base_url, auth={"token": token}, transports=["websocket"])
    try:
        sio.wait()
    except KeyboardInterrupt:
        sio.disconnect()
        sys.exit(0)


if __name__ == "__main__":
    main()
