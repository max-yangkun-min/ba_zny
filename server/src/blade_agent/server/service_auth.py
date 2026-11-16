"""Authentication shared by the server and the future runner.

The key lives on the workspace volume. Creation uses an atomic hard link so
parallel uvicorn workers cannot observe a partially written key or replace one
another's key.
"""

from __future__ import annotations

import asyncio
import hmac
import os
import secrets
import tempfile
from pathlib import Path

from fastapi import HTTPException, Request

_key_path: Path | None = None
_cached_key: bytes | None = None


def configure(workspace: Path) -> None:
    global _key_path, _cached_key
    workspace.mkdir(parents=True, exist_ok=True)
    _cached_key = None
    _key_path = workspace / ".runner-service-key"
    _cached_key = _load_or_create_key()


def _load_or_create_key() -> bytes:
    if _cached_key is not None:
        return _cached_key
    if _key_path is None:
        raise RuntimeError("service key path is not configured")
    try:
        return _key_path.read_bytes()
    except FileNotFoundError:
        pass
    fd, name = tempfile.mkstemp(prefix=".runner-service-key-", dir=_key_path.parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as stream:
            stream.write(secrets.token_bytes(32))
            stream.flush()
            os.fsync(stream.fileno())
        try:
            os.link(name, _key_path)
        except FileExistsError:
            pass
    finally:
        os.unlink(name)
    return _key_path.read_bytes()


async def require_service_auth(request: Request) -> None:
    """Reject user bearer tokens on runner-only routes."""
    header = request.headers.get("Authorization", "")
    prefix = "Bearer "
    if not header.startswith(prefix):
        raise HTTPException(401, "Service authentication required")
    key = await asyncio.to_thread(_load_or_create_key)
    if len(key) != 32 or not hmac.compare_digest(header[len(prefix):], key.hex()):
        raise HTTPException(401, "Service authentication required")
