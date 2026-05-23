#!/usr/bin/env python3
"""Run AgentKit Python SDK examples in order, then run quickstart.py."""

from __future__ import annotations

import asyncio
import os
import re
import sys
from pathlib import Path

from _env import load_dotenv, require_token

SCRIPTS = [
    "01_health.py",
    "02_sessions_list.py",
    "03_session_create.py",
    "04_session_get.py",
    "06_session_history.py",
    "07_workspace_list_dir.py",
    "08_checkpoints.py",
    "09_socket_subscribe.py",
    "05_session_delete.py",
    "quickstart.py",
]


async def run_script(name: str, env: dict[str, str]) -> str:
    print(f"\n== {name} ==")
    args = [sys.executable, str(Path(__file__).with_name(name))]
    if name == "09_socket_subscribe.py":
        args += ["--seconds", env.get("SOCKET_SECONDS", "3")]
    proc = await asyncio.create_subprocess_exec(
        *args,
        env=env,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT,
    )
    output_bytes, _ = await proc.communicate()
    output = output_bytes.decode()
    print(output, end="")
    if proc.returncode:
        raise RuntimeError(f"{name} failed with exit code {proc.returncode}")
    return output


def capture_session_id(output: str) -> str:
    match = re.search(r"SESSION_ID=([^\s]+)", output)
    if not match:
        match = re.search(r"session_id=\s*([^\s]+)", output)
    if not match:
        raise RuntimeError("03_session_create.py did not print a session id")
    return match.group(1)


async def main() -> int:
    load_dotenv()
    require_token()
    env = os.environ.copy()
    env.setdefault("CONFIRM_DELETE", "1")

    try:
        for name in SCRIPTS:
            output = await run_script(name, env)
            if name == "03_session_create.py":
                env["SESSION_ID"] = capture_session_id(output)
    except Exception as exc:
        print(f"\nFAIL {exc}", file=sys.stderr)
        return 1

    print("\nAll examples passed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
