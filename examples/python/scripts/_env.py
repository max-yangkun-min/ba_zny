"""Shared env loading for example scripts."""

from __future__ import annotations

import os
from pathlib import Path

from blade_agent_kit import BladeAgentClient

_ENV_DIR = Path(__file__).resolve().parent.parent
_ENV_FILE = _ENV_DIR / ".env"


def load_dotenv() -> None:
    """Load examples/python/.env if present (does not override existing env)."""
    if not _ENV_FILE.is_file():
        return
    for raw in _ENV_FILE.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = value


def load_client() -> BladeAgentClient:
    load_dotenv()
    base_url = os.environ.get("BLADE_AGENT_URL", "http://127.0.0.1:8020")
    token = os.environ.get("BLADE_AGENT_TOKEN") or None
    return BladeAgentClient(base_url, token=token)


def require_token() -> str:
    load_dotenv()
    token = os.environ.get("BLADE_AGENT_TOKEN", "").strip()
    if not token:
        raise SystemExit("Set BLADE_AGENT_TOKEN in examples/python/.env or environment")
    return token


def session_id_from_env() -> str:
    load_dotenv()
    session_id = os.environ.get("SESSION_ID", "").strip()
    if not session_id:
        raise SystemExit("Set SESSION_ID (run 03_session_create.py or 00_run_all.py first)")
    return session_id
