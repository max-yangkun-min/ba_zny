#!/usr/bin/env python3
"""
Run AgentKit Python SDK examples end-to-end (REST 01–08 + optional Socket 09).

Usage (from blade-agent repo root):
  uv run python examples/python/scripts/00_run_all.py

Options:
  --skip-socket     Skip Socket.IO smoke (step 09)
  --cleanup         Delete the created session at the end
  --socket-seconds  How long to stay subscribed after connect (default 3)
"""

from __future__ import annotations

import argparse
import os
import sys
import time
from typing import Any, Callable

from _env import load_client, load_dotenv, require_token

StepFn = Callable[[], None]


def _ok(label: str) -> None:
    print(f"  OK  {label}")


def _step(name: str, fn: StepFn) -> None:
    print(f"\n== {name} ==")
    fn()


def run_rest_flow(session_id_holder: list[str]) -> None:
    client = load_client()

    def health() -> None:
        data = client.health()
        if not isinstance(data, dict):
            raise RuntimeError(f"unexpected health response: {data!r}")
        _ok(f"health status={data.get('status', data)}")

    def list_sessions() -> None:
        sessions = client.list_sessions()
        _ok(f"list_sessions count={len(sessions)}")

    def create_session() -> None:
        result = client.create_session(intent="AgentKit python integration run")
        session_id = result.get("session_id")
        if not session_id:
            raise RuntimeError(f"create_session missing session_id: {result!r}")
        session_id_holder.append(str(session_id))
        os.environ["SESSION_ID"] = str(session_id)
        _ok(f"create_session session_id={session_id}")

    def get_session() -> None:
        sid = session_id_holder[0]
        detail = client.get_session(sid)
        _ok(f"get_session keys={list(detail.keys())[:6]}")

    def history() -> None:
        sid = session_id_holder[0]
        history = client.get_history(sid)
        nodes = history.get("nodes", [])
        _ok(f"get_history nodes={len(nodes)} active_branch={history.get('active_branch')}")

    def workspace() -> None:
        sid = session_id_holder[0]
        entries = client.list_dir(sid, ".")
        _ok(f"list_dir entries={len(entries)}")

    def checkpoints() -> None:
        sid = session_id_holder[0]
        tree = client.get_checkpoints(sid)
        nodes = tree.get("nodes", [])
        _ok(f"get_checkpoints nodes={len(nodes)} leaf_id={tree.get('leaf_id')}")

    _step("01 health", health)
    _step("02 list_sessions", list_sessions)
    _step("03 create_session", create_session)
    _step("04 get_session", get_session)
    _step("06 history", history)
    _step("07 workspace list_dir", workspace)
    _step("08 checkpoints", checkpoints)


def run_socket_smoke(session_id: str, seconds: float) -> None:
    try:
        import socketio
    except ImportError as exc:
        raise SystemExit(
            "Socket step needs: uv pip install 'python-socketio[client]' (or use --skip-socket)"
        ) from exc

    base_url = os.environ.get("BLADE_AGENT_URL", "http://127.0.0.1:8020").rstrip("/")
    token = require_token()
    events: list[str] = []

    sio = socketio.Client()

    @sio.on("connect")
    def on_connect() -> None:
        events.append("connect")
        sio.emit("session:subscribe", {"session_id": session_id})

    @sio.on("turn:patch")
    def on_turn_patch(_data: dict[str, Any]) -> None:
        events.append("turn:patch")

    @sio.on("workspace:files_changed")
    def on_files_changed(_data: dict[str, Any]) -> None:
        events.append("workspace:files_changed")

    print(f"  connecting {base_url} session={session_id} ({seconds}s)")
    sio.connect(base_url, auth={"token": token}, transports=["websocket"], wait_timeout=15)
    time.sleep(seconds)
    sio.disconnect()
    _ok(f"socket connected; events seen: {events or ['(none, connect only)']}")


def run_cleanup(session_id: str) -> None:
    client = load_client()
    client.delete_session(session_id)
    _ok(f"delete_session {session_id}")


def main() -> int:
    parser = argparse.ArgumentParser(description="AgentKit Python SDK integration run")
    parser.add_argument("--skip-socket", action="store_true", help="Skip Socket.IO smoke test")
    parser.add_argument("--cleanup", action="store_true", help="Delete session created in this run")
    parser.add_argument(
        "--socket-seconds",
        type=float,
        default=3.0,
        help="Seconds to keep Socket subscription open (default 3)",
    )
    args = parser.parse_args()

    load_dotenv()
    require_token()

    print("AgentKit Python SDK — integration run")
    print(f"  BLADE_AGENT_URL={os.environ.get('BLADE_AGENT_URL', 'http://127.0.0.1:8020')}")

    session_ids: list[str] = []
    failed = False

    try:
        run_rest_flow(session_ids)
        if not session_ids:
            raise RuntimeError("no session_id from create step")

        if not args.skip_socket:
            _step("09 socket subscribe (smoke)", lambda: run_socket_smoke(session_ids[0], args.socket_seconds))

        if args.cleanup:
            _step("05 delete_session (cleanup)", lambda: run_cleanup(session_ids[0]))
        else:
            print("\n== done ==")
            print(f"  SESSION_ID={session_ids[0]}")
            print("  (session kept; pass --cleanup to delete, or use 05_session_delete.py)")

    except SystemExit:
        raise
    except Exception as exc:
        failed = True
        print(f"\nFAIL  {exc}", file=sys.stderr)
        if session_ids:
            print(f"  SESSION_ID={session_ids[0]} (partial run)", file=sys.stderr)

    if failed:
        return 1

    print("\nAll steps passed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
