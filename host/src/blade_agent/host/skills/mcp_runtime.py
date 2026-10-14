"""Validate Skill MCP manifests and bind paths in the execution environment."""

from __future__ import annotations

import hashlib
import json
import posixpath
import re
import shlex
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from ..paths import session_workspace_display_path

_ALIAS_RE = re.compile(r"[^a-z0-9]+")
_TEMPLATE_RE = re.compile(r"\$\{([^}]+)\}")
# Executed in the sandbox, not in the Host. exec preserves stdio and signals.
# Workspace is deliberately not saved in baked.json: a session can move folders.
_STDIO_LAUNCH = """import json,os,re,sys
p=json.loads(sys.argv[1]); roots={"SKILL_DIR":sys.argv[2],"SESSION_DIR":os.environ["SESSION_DIR"]}
def expand(v): return re.sub(r"\\$\\{(SKILL_DIR|SESSION_DIR)\\}",lambda m:roots[m[1]],v)
argv=[expand(p["command"]),*[expand(v) for v in p.get("args",[])]]
if argv[0].startswith("./"): argv[0]=os.path.join(roots["SKILL_DIR"],argv[0])
env=dict(os.environ); env.update({k:expand(v) for k,v in p.get("env",{}).items()})
os.execvpe(argv[0],argv,env)
"""


def mcp_alias(skill_id: str) -> str:
    slug = _ALIAS_RE.sub("-", skill_id.lower()).strip("-") or "skill"
    if not slug[0].isalpha():
        slug = f"skill-{slug}"
    digest = hashlib.sha1(skill_id.encode("utf-8")).hexdigest()[:8]
    return f"{slug[:48]}-{digest}"


def _check_text(value: str, *, templates: bool) -> None:
    if "\x00" in value:
        raise ValueError("mcp.json must not contain NUL characters")
    unknown = set(_TEMPLATE_RE.findall(value)) - (
        {"SKILL_DIR", "SESSION_DIR"} if templates else set()
    )
    if unknown:
        raise ValueError(f"Unsupported MCP template: {', '.join(sorted(unknown))}")


def load_mcp_manifest(manifest_path: Path) -> dict[str, Any]:
    """One contract for authoring validation, local prompts and Hub use/update."""
    payload = json.loads(manifest_path.read_text(encoding="utf-8"))
    if not isinstance(payload, dict):
        raise ValueError("mcp.json must contain a JSON object")
    transport = payload.get("type", "stdio")
    if not isinstance(transport, str) or transport not in {"stdio", "streamable-http"}:
        raise ValueError(f"Unsupported MCP transport: {transport}")
    allowed = (
        {"type", "command", "args", "env"}
        if transport == "stdio"
        else {"type", "url", "headers"}
    )
    unknown = payload.keys() - allowed
    if unknown:
        raise ValueError(f"Unsupported mcp.json fields: {', '.join(sorted(unknown))}")
    if transport == "stdio":
        command, args, env = (
            payload.get("command"),
            payload.get("args", []),
            payload.get("env", {}),
        )
        if not isinstance(command, str) or not command.strip():
            raise ValueError("mcp.json command must be a non-empty string")
        if not isinstance(args, list) or not all(
            isinstance(item, str) for item in args
        ):
            raise ValueError("mcp.json args must be a string array")
        if not isinstance(env, dict) or not all(
            isinstance(k, str)
            and isinstance(v, str)
            and k
            and "=" not in k
            and "\x00" not in k
            for k, v in env.items()
        ):
            raise ValueError("mcp.json env must be a string map with valid names")
        for value in [command, *args, *env.values()]:
            _check_text(value, templates=True)
    else:
        url, headers = payload.get("url"), payload.get("headers", {})
        if not isinstance(url, str) or not url or any(c.isspace() for c in url):
            raise ValueError("HTTP MCP url must be a non-empty string")
        _check_text(url, templates=False)
        try:
            parsed = urlsplit(url)
            _ = parsed.port
            hostname = parsed.hostname
        except ValueError as exc:
            raise ValueError("HTTP MCP url has invalid port or hostname") from exc
        if (
            not hostname
            or parsed.username is not None
            or parsed.password is not None
            or "#" in url
        ):
            raise ValueError(
                "HTTP MCP url must be a non-empty string without credentials or fragment"
            )
        if parsed.scheme not in {"http", "https"}:
            raise ValueError("HTTP MCP url must use http or https")
        if not isinstance(headers, dict):
            raise ValueError("HTTP MCP headers must use env: or file: references")
        for key, value in headers.items():
            if (
                not isinstance(key, str)
                or not re.fullmatch(r"[!#$%&'*+.^_`|~0-9A-Za-z-]+", key)
                or not isinstance(value, str)
            ):
                raise ValueError("HTTP MCP headers must use env: or file: references")
            _check_text(value, templates=False)
            if not (
                re.fullmatch(r"env:MCP_[A-Za-z0-9_]+", value)
                or (
                    value.startswith("file:/run/secrets/")
                    and posixpath.normpath(value[5:]).startswith("/run/secrets/")
                )
            ):
                raise ValueError("HTTP MCP headers must use env: or file: references")
    return payload


def ensure_local_mcp_executable(skill_dir: Path) -> None:
    """Restore execute bits when a Hub ZIP omitted them for its MCP entry."""
    manifest_path = skill_dir / "mcp.json"
    if not manifest_path.is_file():
        return
    manifest = load_mcp_manifest(manifest_path)
    if manifest.get("type", "stdio") != "stdio":
        return
    command = manifest["command"]
    if command.startswith("${SKILL_DIR}/"):
        relative = command[len("${SKILL_DIR}/"):]
    elif command.startswith("./"):
        relative = command[2:]
    else:
        return
    root = skill_dir.resolve()
    entry = (root / relative).resolve()
    if not entry.is_relative_to(root):
        raise ValueError("mcp.json command escapes Skill directory")
    if not entry.is_file():
        # Some Skills create their entry during dependency installation.
        return
    mode = entry.stat().st_mode & 0o777
    if not mode & 0o111:
        entry.chmod(mode | 0o111)


def _runtime(payload: dict[str, Any], skill_dir: str) -> dict[str, Any]:
    if payload.get("type") == "streamable-http":
        return {
            "type": "mcp_streamable_http",
            "url": payload["url"],
            "headers": payload.get("headers", {}),
        }
    return {
        "type": "mcp_stdio",
        "command": shlex.join(
            [
                "python3",
                "-c",
                _STDIO_LAUNCH,
                json.dumps(payload, ensure_ascii=False),
                skill_dir,
            ]
        ),
        # All manifest env values are set by the launcher, after resolving the
        # current Workspace. Baking any of them here would freeze old paths.
        "env": {},
    }


def native_mcp2cli_command(
    manifest_path: Path,
    *,
    skill_dir: str,
    path_namespace: str = "sandbox",
) -> str:
    """Build a direct command; Workspace binding happens at each invocation."""
    if path_namespace != "sandbox":
        raise ValueError("plugin MCP requires a session sandbox runtime")
    runtime = _runtime(load_mcp_manifest(manifest_path), skill_dir)
    if runtime["type"] == "mcp_streamable_http":
        args = ["mcp2cli", "--mcp", runtime["url"], "--transport", "streamable"]
        for key, value in sorted(runtime["headers"].items()):
            args.extend(("--auth-header", f"{key}:{value}"))
    else:
        args = ["mcp2cli", "--mcp-stdio", runtime["command"]]
    return shlex.join(args)


def build_mcp_runtime(
    *,
    session_id: str,
    skill_id: str,
    workspace: Path,
    skill_dir: Path,
    runtime_skill_dir: str | None = None,
    path_namespace: str = "sandbox",
) -> dict[str, Any] | None:
    """Return a baked descriptor with a stable package path and live Workspace."""
    if path_namespace != "sandbox":
        raise ValueError("plugin MCP requires a session sandbox runtime")
    manifest = skill_dir / "mcp.json"
    if manifest.is_file():
        if runtime_skill_dir is None:
            # Lightweight callers without a runtime must provide a workspace-
            # relative Skill. Never silently emit an unmapped Host path.
            relative = skill_dir.resolve().relative_to(workspace.resolve())
            runtime_skill_dir = f"{session_workspace_display_path(session_id, workspace)}/{relative.as_posix()}"
        runtime = _runtime(load_mcp_manifest(manifest), runtime_skill_dir)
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
    alias = mcp_alias(skill_id)
    runtime.update(alias=alias, invoke=f"mcp2cli @{alias}")
    return runtime
