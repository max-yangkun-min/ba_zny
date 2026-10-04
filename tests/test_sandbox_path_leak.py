from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from blade_agent.core.protocols.execution import (
    EditResult,
    GrepMatch,
    LsEntry,
    ReadResult,
    WriteResult,
)
from blade_agent.core.runtime.types import ToolCallContext, ToolResult
from blade_agent.host.skills import SkillMeta
from blade_agent.host.skills.prompt_contribution import build_skills_prompt
from blade_agent.host.tool_host import FileToolProvider, SkillKernel
from blade_agent.host.tool_host import file_ops as file_ops_module
from blade_agent.host.tool_host.file_ops import scrub_host_path
from blade_agent.host.sandbox.sandbox import _build_grep_command


DISPLAY_ROOT = "/root/智能助手工作空间/session-1"


class _SandboxLeakFileSystem:
    async def read_file(
        self,
        path: str,
        *,
        offset: int = 0,
        limit: int | None = None,
    ) -> ReadResult:
        del offset, limit
        raise FileNotFoundError(f"文件不存在: {path}")

    async def write_file(self, path: str, content: str) -> WriteResult:
        return WriteResult(chars_written=len(content), path=path)

    async def read_file_bytes(self, path: str) -> bytes:
        del path
        return b"stub"

    async def edit_file(self, path: str, old: str, new: str) -> EditResult:  # pragma: no cover
        del old, new
        return EditResult(path=path)

    async def list_directory(self, path: str = ".") -> list[LsEntry]:  # pragma: no cover
        del path
        return []

    async def grep(
        self,
        pattern: str,
        *,
        path: str = ".",
        include: str | None = None,
    ) -> list[GrepMatch]:  # pragma: no cover
        del pattern, path, include
        return []


def _workspace(tmp_path: Path) -> Path:
    workspace = tmp_path / "host" / "session-1" / "workspace"
    workspace.mkdir(parents=True)
    return workspace


def _context(cwd: Path, *, mode: str = "executing") -> ToolCallContext:
    return ToolCallContext(session_id="s1", loop_name="root", cwd=str(cwd), mode=mode)


def test_build_skills_prompt_uses_sandbox_paths_for_session_skills(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    session_skill = SkillMeta(
        skill_id="session-skill",
        description="会话内技能",
        md_path=str(workspace / ".agents" / "skills" / "demo" / "SKILL.md"),
    )
    global_skill = SkillMeta(
        skill_id="global-skill",
        description="全局技能",
        md_path=str(tmp_path / "global-skills" / "demo" / "SKILL.md"),
    )

    prompt = build_skills_prompt(
        [session_skill, global_skill],
        user_workspace=workspace,
    )

    assert f'path="{DISPLAY_ROOT}/.agents/skills/demo/SKILL.md"' in prompt
    assert str(workspace) not in prompt
    assert str(global_skill.md_path) not in prompt
    assert '<skill id="global-skill">全局技能</skill>' in prompt


def test_build_skills_prompt_uses_separate_runtime_skill_root(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    skill_root = tmp_path / "home" / ".blade" / "runtime" / "session-1" / "skills"
    skill = SkillMeta(
        skill_id="agent-board",
        description="看板任务",
        md_path=str(skill_root / "agent-board" / "SKILL.md"),
    )

    prompt = build_skills_prompt(
        [skill],
        user_workspace=workspace,
        session_skill_root=skill_root,
        session_skill_display_root="/root/.blade/runtime/session-1/skills",
    )

    assert (
        'path="/root/.blade/runtime/session-1/skills/agent-board/SKILL.md"'
        in prompt
    )
    assert str(skill_root) not in prompt
    assert str(workspace) not in prompt


def test_sandbox_grep_command_treats_fixed_patterns_literally() -> None:
    command = _build_grep_command(
        "-literal.with.dot",
        "/root/智能助手工作空间/session-1/report.txt",
        fixed_string=True,
    )

    assert " rg " in command
    assert " --with-filename " in command
    assert " -F -e -literal.with.dot -- " in command
    assert " grep -RHIn " in command


def test_build_skills_prompt_omits_path_for_empty_md_path_in_sandbox(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    remote_skill = SkillMeta(
        skill_id="remote-skill",
        description="远端技能",
        md_path="",
    )

    prompt = build_skills_prompt(
        [remote_skill],
        user_workspace=workspace,
    )

    assert '<skill id="remote-skill">远端技能</skill>' in prompt
    assert 'path="' not in prompt
    assert str(workspace) not in prompt
    assert "/workspace" not in prompt


def test_scrub_host_path_handles_symlink_trailing_slash_and_case(tmp_path: Path) -> None:
    real_workspace = tmp_path / "real" / "workspace"
    real_workspace.mkdir(parents=True)
    alias_workspace = tmp_path / "alias"
    alias_workspace.symlink_to(real_workspace, target_is_directory=True)

    scrubbed_symlink = scrub_host_path(
        f"文件不存在: {real_workspace / 'note.txt'}",
        f"{alias_workspace}/",
    )
    scrubbed_case = scrub_host_path(
        f"文件不存在: {str(real_workspace).upper()}/note.txt",
        str(real_workspace),
    )
    untouched = scrub_host_path(
        f"文件不存在: {tmp_path / 'workspace-shadow.txt'}",
        str(real_workspace),
    )

    assert scrubbed_symlink == "文件不存在: /root/智能助手工作空间/alias/note.txt"
    assert scrubbed_case == "文件不存在: /root/智能助手工作空间/real/note.txt"
    assert untouched.endswith("workspace-shadow.txt")


@pytest.mark.asyncio
async def test_read_document_metadata_uses_sandbox_path_when_enabled(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = _workspace(tmp_path)
    target = workspace / "report.docx"
    target.write_bytes(b"stub")
    provider = FileToolProvider(_SandboxLeakFileSystem())

    monkeypatch.setattr(file_ops_module, "detect_document_kind", lambda _path: "docx")
    monkeypatch.setattr(
        file_ops_module,
        "read_document",
        lambda path, *, pages=None: ("line 1\nline 2", {"parser": "light", "document_kind": "docx"}),
    )

    result = await provider.call_tool(
        "Read",
        {"file_path": "report.docx"},
        context=_context(workspace),
    )

    assert result.is_error is False
    assert result.metadata is not None
    assert result.metadata["path"] == f"{DISPLAY_ROOT}/report.docx"
    assert result.metadata["readonly"] is True
    assert result.metadata["officecli_available"] is False


@pytest.mark.asyncio
async def test_run_skill_tool_scrubs_host_paths_from_nested_error_payload(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    skill_root = workspace / ".agents" / "skills"
    skill_dir = skill_root / "demo"
    skill_dir.mkdir(parents=True)
    meta = SkillMeta(
        skill_id="demo",
        description="演示技能",
        md_path=str(skill_dir / "SKILL.md"),
    )
    registry = SimpleNamespace(get_session_skills=lambda _root: [meta])
    runtime = SimpleNamespace(
        sandbox=SimpleNamespace(supports_deps_install=lambda: True),
        container_skill_location=lambda _skill_dir: (
            "session",
            f"{DISPLAY_ROOT}/.agents/skills/demo",
        ),
    )
    kernel = SkillKernel(
        registry,
        SimpleNamespace(),
        runtime_resolver=lambda _session_id: runtime,
        session_workspace_resolver=lambda _session_id: workspace,
        session_skill_root_resolver=lambda _session_id: skill_root,
    )

    class _Adapter:
        async def call_tool(self, *args, **kwargs) -> ToolResult:
            return ToolResult(
                output=json.dumps(
                    {"error": f"tool failed at {(workspace / '.agents' / 'skills' / 'demo' / 'tools.py')}"},
                    ensure_ascii=False,
                ),
                is_error=True,
            )

    kernel._adapter_for = lambda _skill_dir: _Adapter()  # type: ignore[method-assign]

    result = await kernel._invoke_skill_tool(
        meta=meta,
        skill_dir=skill_dir,
        requested_skill_id="demo",
        tool_local_name="boom",
        tool_args={},
        context=_context(workspace),
    )

    payload = json.loads(result.output)
    assert result.is_error is True
    assert payload["result"]["error"] == (
        f"tool failed at {DISPLAY_ROOT}/.agents/skills/demo/tools.py"
    )
    assert str(workspace) not in result.output


@pytest.mark.asyncio
async def test_write_output_uses_sandbox_path_when_enabled(
    tmp_path: Path,
    sandbox_tag_backing,
) -> None:
    tag_requests = sandbox_tag_backing(DISPLAY_ROOT)
    workspace = _workspace(tmp_path)
    provider = FileToolProvider(_SandboxLeakFileSystem())

    result = await provider.call_tool(
        "Write",
        {"file_path": "nested/out.txt", "content": "hello"},
        context=_context(workspace),
    )

    assert result.is_error is False
    assert f"{DISPLAY_ROOT}/nested/out.txt" in result.output
    assert str(workspace) not in result.output
    assert tag_requests == [(f"{DISPLAY_ROOT}/nested/out.txt", ["AI 生成"])]


@pytest.mark.asyncio
async def test_read_missing_file_error_scrubs_host_workspace_prefix(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    provider = FileToolProvider(_SandboxLeakFileSystem())

    result = await provider.call_tool(
        "Read",
        {"file_path": "missing.txt"},
        context=_context(workspace),
    )

    payload = json.loads(result.output)
    assert result.is_error is True
    assert DISPLAY_ROOT in payload["error"]
    assert str(workspace) not in payload["error"]


@pytest.mark.asyncio
async def test_planning_mode_errors_use_sandbox_plan_path(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    provider = FileToolProvider(_SandboxLeakFileSystem())

    disallowed = await provider.call_tool(
        "Write",
        {"file_path": "notes.txt", "content": "hello"},
        context=_context(workspace, mode="planning"),
    )
    outside = await provider.call_tool(
        "Write",
        {"file_path": "/tmp/outside/PLAN.yaml", "content": "hello"},
        context=_context(workspace, mode="planning"),
    )
    non_root = await provider.call_tool(
        "Write",
        {"file_path": "plans/PLAN.yaml", "content": "hello"},
        context=_context(workspace, mode="planning"),
    )

    errors = [
        json.loads(disallowed.output)["error"],
        json.loads(outside.output)["error"],
        json.loads(non_root.output)["error"],
    ]

    assert errors[0].startswith("规划模式下只能写入 PLAN.yaml")
    assert errors[1].startswith("PLAN.yaml 必须位于工作区根目录")
    assert errors[2].startswith("PLAN.yaml 必须位于工作区根目录")
    for error in errors:
        assert f"{DISPLAY_ROOT}/PLAN.yaml" in error
        assert str(workspace) not in error
