"""Build mcp2cli runtime descriptors for session Skills."""

from __future__ import annotations

import hashlib
import json
import posixpath
import re
import shlex
from urllib.parse import urlsplit
from pathlib import Path
from typing import Any

from ..paths import session_workspace_display_path

_ALIAS_RE = re.compile(r"[^a-z0-9]+")


def mcp_alias(skill_id: str) -> str:
    slug = _ALIAS_RE.sub("-", skill_id.lower()).strip("-") or "skill"
    if not slug[0].isalpha():
        slug = f"skill-{slug}"
    digest = hashlib.sha1(skill_id.encode("utf-8")).hexdigest()[:8]
    return f"{slug[:48]}-{digest}"


def _container_skill_dir(session_id: str, workspace: Path, skill_dir: Path) -> str:
    try:
        relative = skill_dir.resolve().relative_to(workspace.resolve())
    except ValueError:
        return str(skill_dir)
    root = session_workspace_display_path(session_id, workspace)
    return f"{root}/{relative.as_posix()}"


def _native_runtime(
    manifest_path: Path,
    *,
    skill_dir: str,
    session_dir: str,
) -> dict[str, Any]:
    payload = json.loads(manifest_path.read_text(encoding="utf-8"))
    if not isinstance(payload, dict):
        raise ValueError("mcp.json must contain a JSON object")
    command = payload.get("command")
    args = payload.get("args", [])
    env = payload.get("env", {})
    if not isinstance(command, str) or not command.strip():
        raise ValueError("mcp.json command must be a non-empty string")
    if not isinstance(args, list) or not all(isinstance(item, str) for item in args):
        raise ValueError("mcp.json args must be a string array")
    if not isinstance(env, dict) or not all(
        isinstance(key, str) and isinstance(value, str) for key, value in env.items()
    ):
        raise ValueError("mcp.json env must be a string map")

    def expand(value: str) -> str:
        return value.replace("${SKILL_DIR}", skill_dir).replace(
            "${SESSION_DIR}", session_dir
        )

    return {
        "type": "mcp_stdio",
        "command": shlex.join([expand(command), *(expand(item) for item in args)]),
        "env": {key: expand(value) for key, value in env.items()},
    }


def native_mcp2cli_command(
    manifest_path: Path,
    *,
    skill_dir: str,
    session_dir: str,
    plugin_scope: bool = False,
    path_namespace: str = "sandbox",
) -> str:
    """Build the direct mcp2cli command shown for an already-local Skill."""
    if path_namespace != "sandbox":
        raise ValueError("plugin MCP requires a session sandbox runtime")
    payload = json.loads(manifest_path.read_text(encoding="utf-8"))
    if isinstance(payload, dict) and payload.get("type") == "streamable-http":
        url = payload.get("url")
        headers = payload.get("headers", {})
        parsed = urlsplit(url) if isinstance(url, str) else None
        if (
            not isinstance(url, str)
            or not url
            or not parsed.hostname
            or parsed.username is not None
            or parsed.password is not None
            or parsed.fragment
        ):
            raise ValueError("HTTP MCP url must be a non-empty string")
        try:
            parsed.port
        except ValueError as exc:
            raise ValueError("HTTP MCP url has invalid port") from exc
        if parsed.scheme not in {"http", "https"}:
            raise ValueError("HTTP MCP url must use http or https")
        if plugin_scope and parsed.scheme == "http" and parsed.hostname not in {"localhost", "127.0.0.1", "::1"}:
            raise ValueError("remote HTTP MCP must use HTTPS")
        if not isinstance(headers, dict) or not all(isinstance(k, str) and isinstance(v, str) and ((v.startswith("env:MCP_") and v[8:].replace("_", "").isalnum()) or (v.startswith("file:/run/secrets/") and posixpath.normpath(v[5:]).startswith("/run/secrets/"))) if plugin_scope else (isinstance(k, str) and isinstance(v, str) and (v.startswith("env:") or v.startswith("file:"))) for k, v in headers.items()):
            raise ValueError("HTTP MCP headers must use env: or file: references")
        args = ["mcp2cli", "--mcp", url, "--transport", "streamable"]
        for key, value in sorted(headers.items()):
            args.extend(("--auth-header", f"{key}:{value}"))
        return shlex.join(args)
    runtime = _native_runtime(manifest_path, skill_dir=skill_dir, session_dir=session_dir)
    args = ["mcp2cli", "--mcp-stdio", runtime["command"]]
    for key, value in sorted(runtime["env"].items()):
        args.extend(("--env", f"{key}={value}"))
    return shlex.join(args)


def build_mcp_runtime(
    *,
    session_id: str,
    skill_id: str,
    workspace: Path,
    skill_dir: Path,
    path_namespace: str = "sandbox",
) -> dict[str, Any] | None:
    """Return a baked mcp2cli descriptor, or ``None`` for document-only Skills."""
    if path_namespace != "sandbox":
        raise ValueError("plugin MCP requires a session sandbox runtime")
    manifest = skill_dir / "mcp.json"
    if manifest.is_file():
        container_skill_dir = _container_skill_dir(
            session_id, workspace, skill_dir
        )
        payload = json.loads(manifest.read_text(encoding="utf-8"))
        if isinstance(payload, dict) and payload.get("type") == "streamable-http":
            runtime = {"type": "mcp_streamable_http", "url": payload.get("url"), "headers": payload.get("headers", {})}
            parsed = urlsplit(runtime["url"]) if isinstance(runtime["url"], str) else None
            if (
                not isinstance(runtime["url"], str)
                or not runtime["url"]
                or not parsed.hostname
                or parsed.username is not None
                or parsed.password is not None
                or parsed.fragment
            ):
                raise ValueError("HTTP MCP url must be a non-empty string")
            if parsed.scheme not in {"http", "https"}:
                raise ValueError("HTTP MCP url must use http or https")
            if parsed.scheme == "http" and parsed.hostname not in {"localhost", "127.0.0.1", "::1"}:
                raise ValueError("remote HTTP MCP must use HTTPS")
            try:
                parsed.port
            except ValueError as exc:
                raise ValueError("HTTP MCP url has invalid port") from exc
            if not isinstance(runtime["headers"], dict) or not all(isinstance(k, str) and isinstance(v, str) and ((v.startswith("env:MCP_") and v[8:].replace("_", "").isalnum()) or (v.startswith("file:/run/secrets/") and posixpath.normpath(v[5:]).startswith("/run/secrets/"))) for k, v in runtime["headers"].items()):
                raise ValueError("HTTP MCP headers must use env: or file: references")
        else:
            runtime = _native_runtime(manifest, skill_dir=container_skill_dir, session_dir=session_workspace_display_path(session_id, workspace))
    elif (skill_dir / "tools.py").is_file() or (
        skill_dir / "tools" / "__init__.py"
    ).is_file():
        runtime = {
            "type": "legacy_tools_py",
            "command": shlex.join(["blade", "mcp", "legacy", "--skill", skill_id]),
            "env": {},
        }
    else:
        return None

    runtime.update(
        {
            "alias": mcp_alias(skill_id),
            "invoke": f"mcp2cli @{mcp_alias(skill_id)}",
        }
    )
    return runtime
