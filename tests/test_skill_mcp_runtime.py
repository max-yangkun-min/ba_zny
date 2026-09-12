from __future__ import annotations

import json
from pathlib import Path

import pytest

from blade_agent.host.skills.mcp_runtime import (
    build_mcp_runtime,
    mcp_alias,
    native_mcp2cli_command,
)
from blade_agent.host.paths import register_daemon_session_path


def _write_skill(root: Path, *, legacy: bool = False) -> Path:
    skill_dir = root / ".agents" / "skills" / "org" / "demo"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        "---\nname: org/demo\ndescription: demo\n---\n",
        encoding="utf-8",
    )
    if legacy:
        (skill_dir / "tools.py").write_text("__all__ = []\n", encoding="utf-8")
    return skill_dir


def test_legacy_tools_py_builds_standard_mcp2cli_descriptor(tmp_path: Path) -> None:
    skill_dir = _write_skill(tmp_path, legacy=True)

    runtime = build_mcp_runtime(
        session_id="s1",
        skill_id="org/demo",
        workspace=tmp_path,
        skill_dir=skill_dir,
    )

    assert runtime is not None
    assert runtime["type"] == "legacy_tools_py"
    assert runtime["command"] == "blade mcp legacy --skill org/demo"
    assert runtime["invoke"] == f"mcp2cli @{runtime['alias']}"


def test_legacy_tools_py_uses_daemon_workspace_adapter(tmp_path: Path) -> None:
    session_id = "daemon-legacy-session"
    register_daemon_session_path(session_id, "/home/user/.blade/workspaces/session")
    skill_dir = _write_skill(tmp_path, legacy=True)

    runtime = build_mcp_runtime(
        session_id=session_id,
        skill_id="org/demo",
        workspace=tmp_path,
        skill_dir=skill_dir,
    )

    assert runtime is not None
    assert runtime["command"] == "blade mcp legacy --skill org/demo"


def test_native_mcp_manifest_expands_skill_and_session_paths(tmp_path: Path) -> None:
    skill_dir = _write_skill(tmp_path)
    (skill_dir / "mcp.json").write_text(
        json.dumps(
            {
                "command": "python3",
                "args": ["${SKILL_DIR}/server.py"],
                "env": {"STATE_ROOT": "${SESSION_DIR}/state"},
            }
        ),
        encoding="utf-8",
    )

    runtime = build_mcp_runtime(
        session_id="s1",
        skill_id="org/demo",
        workspace=tmp_path,
        skill_dir=skill_dir,
    )

    assert runtime is not None
    assert runtime["type"] == "mcp_stdio"
    assert "/s1/.agents/skills/org/demo/server.py" in runtime["command"]
    assert runtime["env"]["STATE_ROOT"].endswith("/s1/state")


def test_native_mcp_manifest_uses_registered_daemon_workspace(tmp_path: Path) -> None:
    session_id = "daemon-mcp-session"
    register_daemon_session_path(session_id, "/home/user/.blade/workspaces/session")
    skill_dir = _write_skill(tmp_path)
    (skill_dir / "mcp.json").write_text(
        '{"command":"python3","args":["${SKILL_DIR}/server.py"],'
        '"env":{"STATE_ROOT":"${SESSION_DIR}/state"}}',
        encoding="utf-8",
    )

    runtime = build_mcp_runtime(
        session_id=session_id,
        skill_id="org/demo",
        workspace=tmp_path,
        skill_dir=skill_dir,
    )

    assert runtime is not None
    assert "/home/user/.blade/workspaces/session/.agents/skills/org/demo/server.py" in runtime["command"]
    assert runtime["env"]["STATE_ROOT"] == "/home/user/.blade/workspaces/session/state"


def test_document_only_skill_has_no_runtime(tmp_path: Path) -> None:
    skill_dir = _write_skill(tmp_path)

    assert (
        build_mcp_runtime(
            session_id="s1",
            skill_id="org/demo",
            workspace=tmp_path,
            skill_dir=skill_dir,
        )
        is None
    )


def test_native_mcp2cli_command_is_directly_invokable(tmp_path: Path) -> None:
    manifest = tmp_path / "mcp.json"
    manifest.write_text(
        '{"command":"python3","args":["${SKILL_DIR}/server.py"],'
        '"env":{"STATE":"${SESSION_DIR}/state"}}',
        encoding="utf-8",
    )

    command = native_mcp2cli_command(
        manifest,
        skill_dir="/workspace/.agents/skills/demo",
        session_dir="/workspace",
    )

    assert command.startswith("mcp2cli --mcp-stdio ")
    assert "/workspace/.agents/skills/demo/server.py" in command
    assert "--env STATE=/workspace/state" in command


def test_native_mcp2cli_command_rejects_non_sandbox_runtime(tmp_path: Path) -> None:
    manifest = tmp_path / "mcp.json"
    manifest.write_text('{"command":"python3"}', encoding="utf-8")

    with pytest.raises(ValueError, match="session sandbox"):
        native_mcp2cli_command(
            manifest,
            skill_dir="/workspace/.agents/skills/demo",
            session_dir="/workspace",
            path_namespace="native",
        )


def test_build_mcp_runtime_rejects_non_sandbox_runtime(tmp_path: Path) -> None:
    skill_dir = _write_skill(tmp_path)
    (skill_dir / "mcp.json").write_text('{"command":"python3"}', encoding="utf-8")

    with pytest.raises(ValueError, match="session sandbox"):
        build_mcp_runtime(
            session_id="s1",
            skill_id="org/demo",
            workspace=tmp_path,
            skill_dir=skill_dir,
            path_namespace="native",
        )

def test_streamable_http_runtime_uses_transport_and_secret_references(tmp_path: Path) -> None:
    skill_dir = _write_skill(tmp_path)
    (skill_dir / "mcp.json").write_text(json.dumps({"type":"streamable-http","url":"https://mcp.example/mcp","headers":{"Authorization":"env:MCP_TOKEN","X-Key":"file:/run/secrets/key"}}), encoding="utf-8")
    runtime = build_mcp_runtime(session_id="s1", skill_id="org/demo", workspace=tmp_path, skill_dir=skill_dir)
    assert runtime is not None and runtime["type"] == "mcp_streamable_http"
    command = native_mcp2cli_command(skill_dir / "mcp.json", skill_dir="/unused", session_dir="/unused")
    assert "--transport streamable" in command and "Authorization:env:MCP_TOKEN" in command

def test_streamable_http_rejects_plaintext_headers(tmp_path: Path) -> None:
    skill_dir = _write_skill(tmp_path)
    (skill_dir / "mcp.json").write_text(json.dumps({"type":"streamable-http","url":"https://mcp.example/mcp","headers":{"Authorization":"Bearer secret"}}), encoding="utf-8")
    with pytest.raises(ValueError, match="env:|file:"):
        build_mcp_runtime(session_id="s1", skill_id="org/demo", workspace=tmp_path, skill_dir=skill_dir)


def test_streamable_http_rejects_url_credentials(tmp_path: Path) -> None:
    skill_dir = _write_skill(tmp_path)
    (skill_dir / "mcp.json").write_text(
        json.dumps({"type": "streamable-http", "url": "https://user:secret@example/mcp"}),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="non-empty string"):
        build_mcp_runtime(session_id="s1", skill_id="org/demo", workspace=tmp_path, skill_dir=skill_dir)
    with pytest.raises(ValueError, match="non-empty string"):
        native_mcp2cli_command(skill_dir / "mcp.json", skill_dir="/unused", session_dir="/unused")


def test_mcp_alias_is_stable_and_valid() -> None:
    alias = mcp_alias("中文组织/数据分析")

    assert alias.startswith("skill-")
    assert alias == mcp_alias("中文组织/数据分析")
