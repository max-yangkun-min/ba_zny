"""Real directory layouts and process boundaries missed by workspace-local fixtures."""

from __future__ import annotations

import base64
import io
import json
import os
from pathlib import Path
import shlex
import stat
import subprocess
from zipfile import ZipFile, ZipInfo

import pytest

from blade_agent.host.skills.installer import (
    SessionSkillUploadRequest,
    SessionSkillUploadError,
    upload_session_skill,
)
from blade_agent.host.skills.mcp_runtime import (
    build_mcp_runtime,
    native_mcp2cli_command,
)
from blade_agent.host.skills.registry_files import extract_skill_zip
from blade_agent.host.skills.prompt_contribution import build_skills_prompt
from blade_agent.host.skills import SkillMeta, SkillRegistry
from blade_agent.host.skills.use_service import SkillUseService
from blade_agent.host.execution.local import LocalExecutionRuntime
from tests._helpers.fake_sandbox import fake_runtime_provider


def manifest(skill: Path, payload: dict) -> Path:
    skill.mkdir(parents=True, exist_ok=True)
    path = skill / "mcp.json"
    path.write_text(json.dumps(payload))
    return path


@pytest.mark.process
def test_saved_stdio_entry_follows_folder_moves_without_rebake(tmp_path):
    skill = tmp_path / ".blade/runtime/s1/skills/org/中文 skill"
    manifest(
        skill,
        {
            "command": "python3",
            "args": ["${SKILL_DIR}/server.py", "${SESSION_DIR}"],
            "env": {"OUT": "${SESSION_DIR}/result.json", "PACKAGE": "${SKILL_DIR}"},
        },
    )
    (skill / "server.py").write_text(
        "import os,sys,json\nfrom pathlib import Path\nPath(os.environ['OUT']).write_text(json.dumps([sys.argv[1],os.environ['PACKAGE']]))\n"
    )
    descriptor = build_mcp_runtime(
        session_id="s1",
        skill_id="org/demo",
        workspace=tmp_path / "initial",
        skill_dir=skill,
        runtime_skill_dir=str(skill),
    )
    # Save this once, then invoke the same argv across all Folder transitions.
    argv = shlex.split(descriptor["command"])
    for folder in [
        "智能助手工作空间/s1",
        "Groups/中文 A",
        "Groups/B",
        "智能助手工作空间/s1",
    ]:
        workspace = tmp_path / folder
        workspace.mkdir(parents=True, exist_ok=True)
        result = subprocess.run(
            argv,
            cwd=tmp_path,
            env={**os.environ, "SESSION_DIR": str(workspace)},
            capture_output=True,
            text=True,
            timeout=10,
        )
        assert result.returncode == 0, result.stderr
        assert json.loads((workspace / "result.json").read_text()) == [
            str(workspace),
            str(skill),
        ]
    assert descriptor["env"] == {}


def test_skill_zip_and_binary_upload_preserve_executable(tmp_path):
    binary = b"\x7fELF\x00\xff\xfe\x80binary"
    archive = io.BytesIO()
    entry = ZipInfo("demo/bin/server")
    entry.create_system = 3
    entry.external_attr = (stat.S_IFREG | 0o4755) << 16
    with ZipFile(archive, "w") as zf:
        zf.writestr(entry, binary)
    with ZipFile(archive) as zf:
        extract_skill_zip(zf, tmp_path / "zip")
    extracted = tmp_path / "zip/demo/bin/server"
    assert extracted.read_bytes() == binary
    assert extracted.stat().st_mode & 0o111 == 0o111
    assert not extracted.stat().st_mode & stat.S_ISUID


    request = SessionSkillUploadRequest(
        name="org/demo",
        files=[
            {
                "path": "SKILL.md",
                "content": "---\nname: org/demo\ndescription: Demo\n---\n",
            },
            {
                "path": "bin/server",
                "encoding": "base64",
                "content": base64.b64encode(binary).decode(),
                "executable": True,
            },
        ],
    )
    uploaded = (
        Path(upload_session_skill(tmp_path / "upload", request).skill_dir)
        / "bin/server"
    )
    assert uploaded.read_bytes() == binary
    assert uploaded.stat().st_mode & 0o111 == 0o111
    request.files[1].content = "not base64!"
    with pytest.raises(SessionSkillUploadError, match="base64"):
        upload_session_skill(tmp_path / "upload", request)
    assert uploaded.read_bytes() == binary


def test_hub_mcp_entry_missing_zip_execute_bit_is_repaired(tmp_path):
    from blade_agent.host.skills.mcp_runtime import ensure_local_mcp_executable

    skill = tmp_path / "demo"
    entry = skill / "bin" / "video-gen-mcp"
    entry.parent.mkdir(parents=True)
    entry.write_bytes(b"binary")
    entry.chmod(0o644)
    manifest(skill, {"command": "${SKILL_DIR}/bin/video-gen-mcp"})

    ensure_local_mcp_executable(skill)

    assert entry.stat().st_mode & 0o111 == 0o111


@pytest.mark.parametrize(
    "payload",
    [
        {"command": "python3", "cwd": "${SKILL_DIR}"},
        {"command": "python3", "type": "sse"},
        {"command": "python3", "args": ["${WORKSPACE_DIR}/server.py"]},
        {
            "type": "streamable-http",
            "url": "https://example.com/mcp",
            "headers": {"X-Key": "file:${SKILL_DIR}/token"},
        },
        {
            "type": "streamable-http",
            "url": "https://example.com/mcp",
            "headers": {"X-Key": "env:OTHER"},
        },
    ],
    ids=["cwd", "transport", "unknown-template", "http-template", "http-reference"],
)
def test_authoring_local_and_hub_reject_same_invalid_manifest(tmp_path, payload):
    path = manifest(tmp_path / "skill", payload)
    with pytest.raises(ValueError) as direct:
        native_mcp2cli_command(
            path, skill_dir="/runtime/skill"
        )
    with pytest.raises(ValueError) as hub:
        build_mcp_runtime(
            session_id="s1",
            skill_id="org/demo",
            workspace=tmp_path,
            skill_dir=path.parent,
            runtime_skill_dir="/runtime/skill",
        )
    assert str(direct.value) == str(hub.value)


def test_global_skill_reads_host_manifest_but_launches_container_package(tmp_path):
    source = tmp_path / "builtin/demo"
    manifest(source, {"command": "./bin/server"})
    meta = SkillMeta(
        skill_id="demo",
        source_kind="container",
        source_dir=source,
        md_path="/root/.agents/skills/demo/SKILL.md",
    )
    prompt = build_skills_prompt([meta], user_workspace=tmp_path)
    assert 'tool_command="' in prompt
    assert "/root/.agents/skills/demo" in prompt
    assert str(source) not in prompt
    assert "tool_command=" not in build_skills_prompt(
        [meta], user_workspace=tmp_path, path_namespace="native"
    )


@pytest.mark.asyncio
async def test_hub_path_and_launcher_use_runtime_tree_outside_group_workspace(tmp_path):
    workspace = tmp_path / "Groups/a"
    root = tmp_path / ".blade/runtime/s1"
    skill = root / "skills/org/demo"
    manifest(skill, {"command": "./bin/server"})
    (skill / "SKILL.md").write_text("---\nname: org/demo\ndescription: Demo\n---\n")
    runtime = LocalExecutionRuntime(
        workspace, provider=fake_runtime_provider(workspace), runtime_state_root=root
    )
    # Model the mapping that Docker exposes independently from the Group root.
    runtime.container_skill_location = lambda directory: (
        "session",
        "/root/.blade/runtime/s1/skills/org/demo",
    )
    service = SkillUseService(
        SkillRegistry(registry_url="https://example.com"),
        runtime,
        runtime_resolver=lambda sid: runtime,
        session_workspace_resolver=lambda sid: workspace,
        session_skill_root_resolver=lambda sid: root / "skills",
    )
    result = await service.use_hub_skill("s1", "org/demo")
    assert result["path"] == "/root/.blade/runtime/s1/skills/org/demo/SKILL.md"
    assert str(tmp_path) not in result["mcp"]["command"]
    assert "/root/.blade/runtime/s1/skills/org/demo" in result["mcp"]["command"]


@pytest.mark.asyncio
async def test_command_channels_refresh_workspace_without_using_command_cwd(
    tmp_path, monkeypatch
):
    from blade_agent.core.protocols.execution import ExecuteResult
    from blade_agent.host.sandbox.protocol import SandboxExecChunk

    provider = fake_runtime_provider(tmp_path)
    runtime = LocalExecutionRuntime(tmp_path, provider=provider)
    captures = []

    def rebind(root, workspace_path):
        provider.CONTAINER_SESSION_DIR = workspace_path

    async def execute(command, **kwargs):
        captures.append(kwargs)
        return ExecuteResult(output="", exit_code=0)

    async def stream(command, **kwargs):
        captures.append(kwargs)
        yield SandboxExecChunk(kind="end", exit_code=0)

    async def background(bg_id, command, **kwargs):
        captures.append(kwargs)

    async def admission(**kwargs):
        pass

    monkeypatch.setattr(provider, "rebind_workspace", rebind, raising=False)
    monkeypatch.setattr(runtime.sandbox, "execute", execute)
    monkeypatch.setattr(runtime.sandbox, "execute_stream", stream)
    monkeypatch.setattr(runtime.sandbox, "start_background", background)
    monkeypatch.setattr(
        runtime._sandbox_background_manager, "check_admission", admission
    )
    for folder in ["/root/Groups/a", "/root/Groups/b", "/root/智能助手工作空间/s1"]:
        runtime.rebind_workspace(tmp_path, folder)
        env = {"SESSION_DIR": "stale", "OTHER": "kept"}
        await runtime.run_command("probe", cwd="/tmp/subdir", env=env)
        async for _ in runtime.run_command_stream("probe", cwd="/tmp/subdir", env=env):
            pass
        await runtime.run_background("probe", cwd="/tmp/subdir", env=env)
        assert all(
            item["env"] == {"SESSION_DIR": folder, "OTHER": "kept"}
            for item in captures[-3:]
        )
        assert env["SESSION_DIR"] == "stale"
