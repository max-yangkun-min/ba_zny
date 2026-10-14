"""Private, session-scoped MCP source storage."""

from __future__ import annotations

import json
import os
import tempfile
from contextlib import contextmanager
from pathlib import Path
from typing import Any

if os.name == "nt":
    import msvcrt
else:
    import fcntl


def eager_mcp_sources(sources: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Only eagerly exposed sources require discovery before the first run."""
    return [source for source in sources if source.get("exposure") == "eager" or source.get("eager_tools")]


def write_private_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=path.parent,
            prefix=f".{path.name}.", delete=False,
        ) as file:
            temporary = Path(file.name)
            os.chmod(temporary, 0o600)
            json.dump(value, file, ensure_ascii=False)
            file.flush()
            os.fsync(file.fileno())
        os.replace(temporary, path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


@contextmanager
def private_file_lock(directory: Path, name: str):
    directory.mkdir(parents=True, exist_ok=True)
    fd = os.open(directory / name, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        if os.name == "nt":
            os.lseek(fd, 0, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_LOCK, 1)
        else:
            fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        if os.name == "nt":
            os.lseek(fd, 0, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
        else:
            fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)


def save_sources(meta_dir: Path, secret_dir: Path, sources: list[dict[str, Any]]) -> None:
    """Persist public tool policy separately from Bearer credentials."""
    if not sources:
        return
    public = [{key: value for key, value in source.items() if key != "bearer_token"} for source in sources]
    secrets = {source["id"]: source.get("bearer_token") for source in sources if source.get("bearer_token")}
    write_private_json(secret_dir / "mcp-credentials.json", secrets)
    write_private_json(meta_dir / "mcp-sources.json", public)


def read_sources(meta_dir: Path, secret_dir: Path, *, include_credentials: bool = False) -> list[dict[str, Any]]:
    path = meta_dir / "mcp-sources.json"
    if not path.exists():
        return []
    public = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(public, list):
        raise ValueError("Invalid MCP source configuration")
    if not include_credentials:
        return public
    credential_path = secret_dir / "mcp-credentials.json"
    secrets = json.loads(credential_path.read_text(encoding="utf-8")) if credential_path.exists() else {}
    if not isinstance(secrets, dict):
        raise ValueError("Invalid MCP credentials")
    return [{
        **source,
        "bearer_token": secrets.get(source["id"]),
        "credential_revoked": source["id"] in secrets and secrets[source["id"]] is None,
    } for source in public]


def replace_credential(meta_dir: Path, secret_dir: Path, source_id: str, token: str | None) -> None:
    sources = read_sources(meta_dir, secret_dir)
    if not any(source["id"] == source_id for source in sources):
        raise KeyError(source_id)
    path = secret_dir / "mcp-credentials.json"
    with private_file_lock(secret_dir, "mcp-credentials.lock"):
        secrets = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
        # Missing means intentionally anonymous; null means explicitly revoked.
        secrets[source_id] = token
        write_private_json(path, secrets)
