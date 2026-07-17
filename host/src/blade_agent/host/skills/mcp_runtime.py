"""Build mcp2cli runtime descriptors for session Skills."""

from __future__ import annotations

import hashlib
import json
import re
import shlex
from pathlib import Path
from typing import Any

from ..container_paths import container_workspace_path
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
) -> str:
    """Build the direct mcp2cli command shown for an already-local Skill."""
    runtime = _native_runtime(
        manifest_path,
        skill_dir=skill_dir,
        session_dir=session_dir,
    )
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
) -> dict[str, Any] | None:
    """Return a baked mcp2cli descriptor, or ``None`` for document-only Skills."""
    manifest = skill_dir / "mcp.json"
    if manifest.is_file():
        container_skill_dir = _container_skill_dir(
            session_id, workspace, skill_dir
        )
        runtime = _native_runtime(
            manifest,
            skill_dir=container_skill_dir,
            session_dir=session_workspace_display_path(session_id, workspace),
        )
    elif (skill_dir / "tools.py").is_file() or (
        skill_dir / "tools" / "__init__.py"
    ).is_file():
        runtime_workspace = session_workspace_display_path(session_id, workspace)
        adapter_path = "/usr/local/lib/blade/legacy_skill_mcp.py"
        if runtime_workspace != container_workspace_path(session_id):
            adapter_path = f"{runtime_workspace}/.agent/runner/legacy_skill_mcp.py"
        runtime = {
            "type": "legacy_tools_py",
            "command": shlex.join(
                [
                    "python3",
                    adapter_path,
                    "--skill",
                    skill_id,
                ]
            ),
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
