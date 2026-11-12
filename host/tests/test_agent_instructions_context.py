from __future__ import annotations

import asyncio

from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

import blade_agent.host.instructions.prompt_contribution as contribution_module
import blade_agent.host.instructions.renderer as renderer_module
from blade_agent.host.instructions.reader import LocalInstructionFileSystem, RuntimeInstructionFileSystem
from blade_agent.host.instructions.prompt_contribution import (
    _display_source,
    build_instruction_inputs,
)
from blade_agent.host.instructions.types import (
    InstructionDiagnostic,
    InstructionDiscoveryConfig,
    SafeFileRead,
)
from blade_agent.host.orchestrator.prompt import PromptBuilder
from blade_agent.host.prompting.context_projector import ContextProjector
from blade_agent.host.prompting.types import (
    Absent,
    AssembledContext,
    ContextLoadContext,
    ContextServices,
    Present,
    Unavailable,
)
from blade_agent.host.sessions import ContextBuilder, JsonlHistoryStore, MODES, ModeId
from blade_agent.host.solutions import Solution, SolutionRegistry, compile_template


def _config(workspace: Path) -> InstructionDiscoveryConfig:
    fs = LocalInstructionFileSystem()
    return InstructionDiscoveryConfig(
        host_file_system=fs,
        workspace_file_system=fs,
        workspace_root=workspace,
        workspace_cwd=workspace,
        workspace_visible_root="/workspace",
    )


class _RejectingInstructionFileSystem(LocalInstructionFileSystem):
    def __init__(self, rejected_path: Path, reason: str) -> None:
        super().__init__()
        self._rejected_path = rejected_path
        self._reason = reason

    def read_file_no_follow(
        self,
        path: Path,
        *,
        authorized_root: Path,
        max_bytes: int,
    ) -> SafeFileRead:
        if path == self._rejected_path:
            return SafeFileRead(content=None, rejection_reason=self._reason)
        return super().read_file_no_follow(
            path,
            authorized_root=authorized_root,
            max_bytes=max_bytes,
        )


_INSTRUCTION_ATOMS = (
    "agent-instructions-solution",
    "agent-instructions-home",
    "agent-instructions-workspace-files",
)


def _constant_fetcher(value: Any) -> Any:
    """把一个静态值包成 #2540 的 async ContextServices fetcher。"""

    async def fetch(_context: ContextLoadContext) -> Any:
        return value

    return fetch


@pytest.mark.asyncio
async def test_group_instructions_and_skills_are_independent_contexts(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    async def fail_instruction_discovery(_context: Any) -> Any:
        return contribution_module._LoadedInstructions(
            shared_error="agent-instructions-discovery-failed"
        )

    monkeypatch.setattr(
        contribution_module, "_load_instructions", fail_instruction_discovery
    )
    builder = PromptBuilder()
    result = builder.build_prompt(
        mode=MODES[ModeId.EXECUTING],
        base_prompt="base",
        cwd=str(tmp_path),
        user_workspace=tmp_path,
        instruction_config=_config(tmp_path),
        skills=(
            SimpleNamespace(
                skill_id="hub/document-editor",
                description="编辑文档",
                md_path="/runtime/skills/document-editor/SKILL.md",
                source_kind="container",
            ),
        ),
    )

    assert result.assemble_context is not None
    assembly = await builder.assemble(
        result.assemble_context,
        services=ContextServices(
            group_instruction=_constant_fetcher(
                ("project-1", "所有交付物使用中文。")
            ),
        ),
    )
    contexts = {item.name: item.result for item in assembly.contexts}

    assert isinstance(contexts["skill-catalog"], Present)
    assert "hub/document-editor" in contexts["skill-catalog"].value.content
    assert isinstance(contexts["agent-instructions-chat-group"], Present)
    assert (
        "所有交付物使用中文。"
        in contexts["agent-instructions-chat-group"].value.content
    )
    assert isinstance(contexts["agent-instructions-workspace"], Unavailable)
    assert isinstance(contexts["agent-instructions-workspace-files"], Unavailable)


def _merged_instructions(assembly: Any) -> Any:
    """把三个说明原子合成一个视图，供只关心"最终有哪些说明"的用例使用。

    任一原子 Unavailable 就整体 Unavailable；全都没有内容就是 Absent。
    只关心单个 scope 的用例直接按原子名取，不要用这个。
    """
    from blade_agent.host.prompting.types import (
        Absent,
        AssembledContext,
        ContextSource,
        ContextValue,
        Present,
        Unavailable,
    )

    by_name = {item.name: item for item in assembly.contexts}
    parts: list[str] = []
    sources: list[Any] = []
    for name in _INSTRUCTION_ATOMS:
        item = by_name[name]
        if isinstance(item.result, Unavailable):
            return item
        if isinstance(item.result, Present):
            parts.append(str(item.result.value.content))
            sources.extend(item.result.value.display.get("sources") or [])
    merged_order = by_name[_INSTRUCTION_ATOMS[0]].order
    if not parts:
        return AssembledContext(
            name="agent-instructions",
            order=merged_order,
            result=Absent(),
        )
    return AssembledContext(
        name="agent-instructions",
        order=merged_order,
        result=Present(
            ContextValue(
                content="\n\n".join(parts),
                source=ContextSource(
                    kind="agent-instructions",
                    form="instructions",
                    key="merged-for-test",
                ),
                display={"title": "项目说明", "sources": sources},
            )
        ),
    )


async def _agent_context(
    builder: PromptBuilder,
    workspace: Path,
    *,
    is_child: bool = False,
) -> tuple[Any, AssembledContext]:
    result = builder.build_prompt(
        mode=MODES[ModeId.EXECUTING],
        base_prompt="base",
        cwd=str(workspace),
        user_workspace=workspace,
        is_child_agent=is_child,
        instruction_config=_config(workspace),
    )
    assert result.assemble_context is not None
    assembly = await builder.assemble(result.assemble_context)
    context = _merged_instructions(assembly)
    return result, context


def _append_projection(
    store: JsonlHistoryStore,
    entries: tuple[dict[str, Any], ...],
    tip: str | None,
) -> str | None:
    for entry in entries:
        tip = store.append(entry, branch_tip=tip)
    return tip


def test_instruction_inputs_use_session_setup_prompt_source(tmp_path: Path) -> None:
    class Manager:
        def workspace_display_path(self, _session_id: str) -> str:
            return "/runtime/workspace"

        def blade_meta_dir(self, _session_id: str) -> Path:
            return tmp_path / ".blade"

        def read_session_setup_snapshot(self, _session_id: str) -> dict[str, Any]:
            return {
                "biz_role_id": "legal",
                "prompt_source": "SNAPSHOT ROLE {{ session.id }}",
            }

    config, inline = build_instruction_inputs(
        session_id="session-1",
        session_manager=Manager(),
        workspace=SimpleNamespace(
            runtime_home="/root",
            tool_cwd="/runtime/workspace",
        ),
        runtime=None,
    )

    assert config is not None
    assert config.home_root is None
    assert config.workspace_root is None
    assert len(inline) == 1
    assert inline[0].scope == "solution-role"
    assert inline[0].content == "SNAPSHOT ROLE {{ session.id }}"
    assert inline[0].source_path.startswith("session-setup:session-1:legal")


def test_instruction_inputs_tolerate_minimal_session_manager(tmp_path: Path) -> None:
    config, inline = build_instruction_inputs(
        session_id="session-1",
        session_manager=object(),
        workspace=SimpleNamespace(
            runtime_home="/root",
            tool_cwd=str(tmp_path),
        ),
        runtime=None,
    )

    assert config.home_root is None
    assert config.solution_root is None
    assert config.workspace_root is None
    assert inline == ()


@pytest.mark.asyncio
async def test_solution_and_role_fallback_are_selected_by_scope(tmp_path: Path) -> None:
    snapshot = tmp_path / ".blade" / "session-solution"
    snapshot.mkdir(parents=True)
    (snapshot / "AGENTS.md.j2").write_text(
        "UNIQUE SOLUTION SNAPSHOT",
        encoding="utf-8",
    )

    class Manager:
        def workspace_display_path(self, _session_id: str) -> str:
            return str(tmp_path / "workspace")

        def blade_meta_dir(self, _session_id: str) -> Path:
            return tmp_path / ".blade"

        def read_session_setup_snapshot(self, _session_id: str) -> dict[str, Any]:
            return {
                "biz_role_id": "default",
                "prompt_source": "UNIQUE ROLE FALLBACK",
            }

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    config, inline = build_instruction_inputs(
        session_id="session-1",
        session_manager=Manager(),
        workspace=SimpleNamespace(
            runtime_home=str(tmp_path / "home"),
            tool_cwd=str(workspace),
        ),
        runtime=object(),
    )
    assert config is not None
    assert len(inline) == 1
    config = replace(
        config,
        home_root=None,
        home_file_system=config.host_file_system,
        workspace_file_system=config.host_file_system,
    )
    builder = PromptBuilder()
    prompt = builder.build_prompt(
        mode=MODES[ModeId.EXECUTING],
        instruction_config=config,
        instruction_inline_sources=inline,
    )
    assert prompt.assemble_context is not None

    assembly = await builder.assemble(prompt.assemble_context)
    context = _merged_instructions(assembly)

    assert isinstance(context.result, Present)
    assert str(context.result.value.content).count("UNIQUE SOLUTION SNAPSHOT") == 1
    assert str(context.result.value.content).count("UNIQUE ROLE FALLBACK") == 1


@pytest.mark.asyncio
async def test_top_only_solution_is_not_reinjected_as_synthetic_role(
    tmp_path: Path,
) -> None:
    snapshot = tmp_path / ".blade" / "session-solution"
    snapshot.mkdir(parents=True)
    template_source = "TOP ONLY SOLUTION {{ session.id }}"
    (snapshot / "AGENTS.md.j2").write_text(template_source, encoding="utf-8")

    class Manager:
        def workspace_display_path(self, _session_id: str) -> str:
            return str(tmp_path / "workspace")

        def blade_meta_dir(self, _session_id: str) -> Path:
            return tmp_path / ".blade"

        def read_session_setup_snapshot(self, _session_id: str) -> dict[str, Any]:
            return {"biz_role_id": "default", "prompt_source": ""}

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    config, inline = build_instruction_inputs(
        session_id="session-1",
        session_manager=Manager(),
        workspace=SimpleNamespace(tool_cwd=str(workspace)),
        runtime=None,
    )
    solution = Solution(
        manifest_id="top-only",
        name="Top only",
        version="1.0.0",
        layout_type="default",
        source_dir=tmp_path,
        compiled_template=compile_template(template_source, name="top-only"),
    )
    builder = PromptBuilder()
    prompt = builder.build_prompt(
        mode=MODES[ModeId.EXECUTING],
        session_id="session-1",
        solution=solution,
        biz_role_id="default",
        instruction_config=config,
        instruction_inline_sources=inline,
    )
    assert prompt.assemble_context is not None

    assembly = await builder.assemble(prompt.assemble_context)
    context = _merged_instructions(assembly)

    assert isinstance(context.result, Present)
    content = str(context.result.value.content)
    assert content.count("TOP ONLY SOLUTION session-1") == 1
    assert 'scope="solution-role"' not in content


@pytest.mark.asyncio
async def test_home_instructions_and_sandbox_description_coexist(tmp_path: Path) -> None:
    """沙盒说明不再伪装成 home 说明，所以不会被用户的 AGENTS.md 顶掉。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    home = tmp_path / "home"
    agents_dir = home / ".agents"
    agents_dir.mkdir(parents=True)
    (agents_dir / "AGENTS.md").write_text("RUNTIME HOME", encoding="utf-8")
    fs = LocalInstructionFileSystem()
    config = replace(
        _config(workspace),
        home_root=home,
        home_file_system=fs,
        home_visible_root="/root",
    )
    builder = PromptBuilder()
    prompt = builder.build_prompt(
        mode=MODES[ModeId.EXECUTING],
        instruction_config=config,
    )
    assert prompt.assemble_context is not None

    assembly = await builder.assemble(
        prompt.assemble_context,
        services=ContextServices(
            sandbox_agents_md=_constant_fetcher("BAKED SANDBOX BODY"),
        ),
    )
    by_name = {item.name: item.result for item in assembly.contexts}

    instructions = by_name["agent-instructions-home"]
    assert isinstance(instructions, Present)
    instruction_content = str(instructions.value.content)
    assert instruction_content.count("RUNTIME HOME") == 1
    assert "BAKED SANDBOX BODY" not in instruction_content

    description = by_name["sandbox-description"]
    assert isinstance(description, Present)
    description_content = str(description.value.content)
    assert "BAKED SANDBOX BODY" in description_content
    assert "请不要修改" in description_content


@pytest.mark.asyncio
async def test_home_read_failure_is_not_masked_by_sandbox_description(
    tmp_path: Path,
) -> None:
    """平台内容不再替用户的 home 说明兜底——读不了就如实报告，不拿平台文案顶上。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    home = tmp_path / "home"
    agents_dir = home / ".agents"
    agents_dir.mkdir(parents=True)
    agents = agents_dir / "AGENTS.md"
    agents.write_text("UNREADABLE HOME", encoding="utf-8")
    fs = _RejectingInstructionFileSystem(agents, "permission-denied")
    config = replace(
        _config(workspace),
        host_file_system=fs,
        workspace_file_system=fs,
        home_root=home,
        home_file_system=fs,
        home_visible_root="/root",
    )
    builder = PromptBuilder()
    prompt = builder.build_prompt(
        mode=MODES[ModeId.EXECUTING],
        instruction_config=config,
    )
    assert prompt.assemble_context is not None

    assembly = await builder.assemble(
        prompt.assemble_context,
        services=ContextServices(
            sandbox_agents_md=_constant_fetcher("BAKED SANDBOX BODY"),
        ),
    )
    by_name = {item.name: item.result for item in assembly.contexts}

    assert isinstance(by_name["agent-instructions-home"], Unavailable)
    assert isinstance(by_name["sandbox-description"], Present)


@pytest.mark.asyncio
async def test_instruction_template_is_strictly_rendered_once(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    solution = tmp_path / "solution"
    solution.mkdir()
    (solution / "AGENTS.md.j2").write_text(
        "SOLUTION {{ session.id }}",
        encoding="utf-8",
    )
    render_calls: list[str] = []
    original_render = renderer_module.render_instruction_document

    def recording_render(document: Any) -> str:
        if document.is_template:
            render_calls.append(document.agent_visible_path)
        return original_render(document)

    monkeypatch.setattr(
        contribution_module,
        "render_instruction_document",
        recording_render,
    )
    monkeypatch.setattr(
        renderer_module,
        "render_instruction_document",
        recording_render,
    )
    builder = PromptBuilder()
    prompt = builder.build_prompt(
        mode=MODES[ModeId.EXECUTING],
        session_id="session-1",
        instruction_config=replace(_config(workspace), solution_root=solution),
    )
    assert prompt.assemble_context is not None

    assembly = await builder.assemble(prompt.assemble_context)
    context = _merged_instructions(assembly)

    assert isinstance(context.result, Present)
    assert "SOLUTION session-1" in str(context.result.value.content)
    assert render_calls == ["/runtime/solution/AGENTS.md.j2"]


@pytest.mark.asyncio
async def test_role_snapshot_template_uses_discovery_reader(tmp_path: Path) -> None:
    snapshot = tmp_path / ".blade" / "session-solution"
    role_root = snapshot / "roles" / "legal"
    role_root.mkdir(parents=True)
    (role_root / "AGENTS.md.j2").write_text(
        "ROLE SNAPSHOT {{ session.id }}",
        encoding="utf-8",
    )

    class Manager:
        def workspace_display_path(self, _session_id: str) -> str:
            return str(tmp_path / "workspace")

        def blade_meta_dir(self, _session_id: str) -> Path:
            return tmp_path / ".blade"

        def read_session_setup_snapshot(self, _session_id: str) -> dict[str, Any]:
            return {
                "biz_role_id": "legal",
                "prompt_source": "ROLE SNAPSHOT {{ session.id }}",
            }

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    config, inline = build_instruction_inputs(
        session_id="session-1",
        session_manager=Manager(),
        workspace=SimpleNamespace(
            runtime_home=str(tmp_path / "home"),
            tool_cwd=str(workspace),
        ),
        runtime=object(),
    )
    assert config is not None
    assert config.role_root == role_root
    assert len(inline) == 1
    config = replace(
        config,
        home_root=None,
        home_file_system=config.host_file_system,
        workspace_file_system=config.host_file_system,
    )
    builder = PromptBuilder()
    prompt = builder.build_prompt(
        mode=MODES[ModeId.EXECUTING],
        session_id="session-1",
        instruction_config=config,
        instruction_inline_sources=inline,
    )
    assert prompt.assemble_context is not None

    assembly = await builder.assemble(prompt.assemble_context)
    context = _merged_instructions(assembly)

    assert isinstance(context.result, Present)
    assert str(context.result.value.content).count("ROLE SNAPSHOT session-1") == 1
    assert any(
        source.get("scope") == "solution-role"
        and source.get("adopted") is True
        and source.get("agent_visible_path")
        == "/runtime/solution/roles/legal/AGENTS.md.j2"
        for source in context.result.value.display["sources"]
    )


@pytest.mark.parametrize(
    ("invalid_target", "rejection_reason"),
    [
        pytest.param("dangling-link", "dangling-link", id="dangling-link"),
        pytest.param("out-of-root", "out-of-root", id="out-of-root"),
        pytest.param("directory", "non-regular-target", id="directory"),
    ],
)
@pytest.mark.asyncio
async def test_rejected_role_snapshot_template_uses_persisted_fallback(
    tmp_path: Path,
    invalid_target: str,
    rejection_reason: str,
) -> None:
    snapshot = tmp_path / ".blade" / "session-solution"
    role_root = snapshot / "roles" / "legal"
    role_root.mkdir(parents=True)
    template = role_root / "AGENTS.md.j2"
    if invalid_target == "dangling-link":
        template.symlink_to(role_root / "missing.md")
    elif invalid_target == "out-of-root":
        outside = tmp_path / "outside.md"
        outside.write_text("OUTSIDE ROLE", encoding="utf-8")
        template.symlink_to(outside)
    else:
        template.mkdir()

    class Manager:
        def workspace_display_path(self, _session_id: str) -> str:
            return str(tmp_path / "workspace")

        def blade_meta_dir(self, _session_id: str) -> Path:
            return tmp_path / ".blade"

        def read_session_setup_snapshot(self, _session_id: str) -> dict[str, Any]:
            return {
                "biz_role_id": "legal",
                "prompt_source": "PERSISTED ROLE FALLBACK {{ session.id }}",
            }

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    config, inline = build_instruction_inputs(
        session_id="session-1",
        session_manager=Manager(),
        workspace=SimpleNamespace(
            runtime_home=str(tmp_path / "home"),
            tool_cwd=str(workspace),
        ),
        runtime=object(),
    )
    assert config is not None
    config = replace(
        config,
        home_root=None,
        home_file_system=config.host_file_system,
        workspace_file_system=config.host_file_system,
    )
    builder = PromptBuilder()
    prompt = builder.build_prompt(
        mode=MODES[ModeId.EXECUTING],
        session_id="session-1",
        instruction_config=config,
        instruction_inline_sources=inline,
    )
    assert prompt.assemble_context is not None

    assembly = await builder.assemble(prompt.assemble_context)
    context = _merged_instructions(assembly)

    assert isinstance(context.result, Present)
    assert "PERSISTED ROLE FALLBACK session-1" in str(context.result.value.content)
    assert any(
        source.get("agent_visible_path")
        == "/runtime/solution/roles/legal/AGENTS.md.j2"
        and source.get("adopted") is False
        and source.get("rejection_reason") == rejection_reason
        for source in context.result.value.display["sources"]
    )


@pytest.mark.asyncio
async def test_role_snapshot_template_render_failure_uses_persisted_fallback(
    tmp_path: Path,
) -> None:
    snapshot = tmp_path / ".blade" / "session-solution"
    role_root = snapshot / "roles" / "legal"
    role_root.mkdir(parents=True)
    (role_root / "AGENTS.md.j2").write_text(
        "BROKEN SNAPSHOT {{ missing_value }}",
        encoding="utf-8",
    )

    class Manager:
        def workspace_display_path(self, _session_id: str) -> str:
            return str(tmp_path / "workspace")

        def blade_meta_dir(self, _session_id: str) -> Path:
            return tmp_path / ".blade"

        def read_session_setup_snapshot(self, _session_id: str) -> dict[str, Any]:
            return {
                "biz_role_id": "legal",
                "prompt_source": "PERSISTED ROLE FALLBACK {{ session.id }}",
            }

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    config, inline = build_instruction_inputs(
        session_id="session-1",
        session_manager=Manager(),
        workspace=SimpleNamespace(
            runtime_home=str(tmp_path / "home"),
            tool_cwd=str(workspace),
        ),
        runtime=object(),
    )
    assert config is not None
    config = replace(
        config,
        home_root=None,
        home_file_system=config.host_file_system,
        workspace_file_system=config.host_file_system,
    )
    builder = PromptBuilder()
    prompt = builder.build_prompt(
        mode=MODES[ModeId.EXECUTING],
        session_id="session-1",
        instruction_config=config,
        instruction_inline_sources=inline,
    )
    assert prompt.assemble_context is not None

    assembly = await builder.assemble(prompt.assemble_context)
    context = _merged_instructions(assembly)

    assert isinstance(context.result, Present)
    content = str(context.result.value.content)
    assert "PERSISTED ROLE FALLBACK session-1" in content
    assert "BROKEN SNAPSHOT" not in content
    assert any(
        source.get("agent_visible_path")
        == "/runtime/solution/roles/legal/AGENTS.md.j2"
        and source.get("adopted") is False
        and source.get("rejection_reason") == "template-render-failed"
        for source in context.result.value.display["sources"]
    )


@pytest.mark.asyncio
async def test_solution_success_does_not_suppress_broken_role_fallback(
    tmp_path: Path,
) -> None:
    snapshot = tmp_path / ".blade" / "session-solution"
    role_root = snapshot / "roles" / "legal"
    role_root.mkdir(parents=True)
    (snapshot / "AGENTS.md.j2").write_text(
        "TOP SOLUTION {{ session.id }}",
        encoding="utf-8",
    )
    (role_root / "AGENTS.md.j2").write_text(
        "BROKEN ROLE {{ missing_value }}",
        encoding="utf-8",
    )

    class Manager:
        def workspace_display_path(self, _session_id: str) -> str:
            return str(tmp_path / "workspace")

        def blade_meta_dir(self, _session_id: str) -> Path:
            return tmp_path / ".blade"

        def read_session_setup_snapshot(self, _session_id: str) -> dict[str, Any]:
            return {
                "biz_role_id": "legal",
                "prompt_source": "PERSISTED ROLE {{ session.id }}",
            }

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    config, inline = build_instruction_inputs(
        session_id="session-1",
        session_manager=Manager(),
        workspace=SimpleNamespace(tool_cwd=str(workspace)),
        runtime=None,
    )
    builder = PromptBuilder()
    prompt = builder.build_prompt(
        mode=MODES[ModeId.EXECUTING],
        session_id="session-1",
        instruction_config=config,
        instruction_inline_sources=inline,
    )
    assert prompt.assemble_context is not None

    assembly = await builder.assemble(prompt.assemble_context)
    context = _merged_instructions(assembly)

    assert isinstance(context.result, Present)
    content = str(context.result.value.content)
    assert content.count("TOP SOLUTION session-1") == 1
    assert content.count("PERSISTED ROLE session-1") == 1
    assert "BROKEN ROLE" not in content


@pytest.mark.asyncio
async def test_out_of_root_instruction_target_is_not_exposed_in_display(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    nested = workspace / "nested"
    nested.mkdir(parents=True)
    (workspace / ".git").mkdir()
    outside = tmp_path / "private" / "AGENTS.md"
    outside.parent.mkdir()
    outside.write_text("HOST PRIVATE PATH", encoding="utf-8")
    (workspace / "AGENTS.md").symlink_to(outside)
    (nested / "AGENTS.md").write_text("VALID NESTED RULE", encoding="utf-8")

    builder = PromptBuilder()
    config = replace(_config(workspace), workspace_cwd=nested)
    prompt = builder.build_prompt(
        mode=MODES[ModeId.EXECUTING],
        cwd=str(nested),
        user_workspace=workspace,
        instruction_config=config,
    )
    assert prompt.assemble_context is not None

    assembly = await builder.assemble(prompt.assemble_context)
    context = _merged_instructions(assembly)

    assert isinstance(context.result, Present)
    sources = context.result.value.display["sources"]
    assert isinstance(sources, list)
    rejected = next(
        source
        for source in sources
        if source.get("rejection_reason") == "out-of-root"
    )
    assert rejected == {
        "agent_visible_path": "/workspace/AGENTS.md",
        "scope": "workspace",
        "adopted": False,
        "rejection_reason": "out-of-root",
        "truncated": False,
    }
    assert str(outside) not in str(sources)


@pytest.mark.parametrize(
    ("reason", "expected"),
    [
        ("resolve-failed:5", "resolve-failed"),
        ("read-failed:/private/mount", "read-failed"),
        ("unexpected /private/mount", "read-failed"),
    ],
)
def test_instruction_display_reports_only_rejection_category(
    reason: str,
    expected: str,
) -> None:
    source = _display_source(
        InstructionDiagnostic(
            discovered_path="/host/workspace/AGENTS.md",
            resolved_target="/private/mount/AGENTS.md",
            agent_visible_path="/workspace/AGENTS.md",
            scope="workspace",
            adopted=False,
            rejection_reason=reason,
            truncated=False,
        )
    )

    assert source["rejection_reason"] == expected
    assert "/private/mount" not in str(source)


@pytest.mark.asyncio
async def test_agent_instructions_lifecycle_and_old_session_initial(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    agents = workspace / "AGENTS.md"
    agents.write_text("VERSION ONE", encoding="utf-8")
    builder = PromptBuilder()
    projector = ContextProjector()
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    context_builder = ContextBuilder(store)

    result, first_context = await _agent_context(builder, workspace)
    assert isinstance(first_context.result, Present)
    assert "VERSION ONE" in str(first_context.result.value.content)
    assert "VERSION ONE" not in result.system_prompt
    initial = projector.project(
        session_id="session-1",
        context_builder=context_builder,
        expected=(first_context,),
        branch_tip=None,
    )
    assert initial.projected[0].reason == "initial"
    tip = _append_projection(store, initial.history_entries, None)

    _, unchanged_context = await _agent_context(builder, workspace)
    unchanged = projector.project(
        session_id="session-1",
        context_builder=context_builder,
        expected=(unchanged_context,),
        branch_tip=tip,
    )
    assert unchanged.projected[0].action == "retained"
    assert unchanged.history_entries == ()

    agents.write_text("VERSION TWO", encoding="utf-8")
    _, changed_context = await _agent_context(builder, workspace)
    changed = projector.project(
        session_id="session-1",
        context_builder=context_builder,
        expected=(changed_context,),
        branch_tip=tip,
    )
    assert (changed.projected[0].action, changed.projected[0].reason) == (
        "published",
        "changed",
    )

    agents.unlink()
    _, absent_context = await _agent_context(builder, workspace)
    assert isinstance(absent_context.result, Absent)
    removed = projector.project(
        session_id="session-1",
        context_builder=context_builder,
        expected=(absent_context,),
        branch_tip=tip,
    )
    assert removed.projected[0].action == "removed"

    agents.write_text("VERSION ONE", encoding="utf-8")
    compaction_tip = store.append(
        {
            "kind": "compaction",
            "message": {
                "role": "user",
                "content": "<compaction-summary>summary</compaction-summary>",
            },
            "data": {
                "summary_range": {
                    "start_entry_id": tip,
                    "end_entry_id": tip,
                }
            },
        },
        branch_tip=tip,
    )
    _, rehydrate_context = await _agent_context(builder, workspace)
    retained_cut = projector.project(
        session_id="session-1",
        context_builder=context_builder,
        expected=(rehydrate_context,),
        branch_tip=compaction_tip,
    )
    assert retained_cut.projected[0].reason == "unchanged"
    assert retained_cut.history_entries == ()

    rangeless_tip = store.append(
        {
            "kind": "compaction",
            "message": {
                "role": "user",
                "content": "<compaction-summary>summary</compaction-summary>",
            },
            "data": {},
        },
        branch_tip=tip,
    )
    rehydrated = projector.project(
        session_id="session-1",
        context_builder=context_builder,
        expected=(rehydrate_context,),
        branch_tip=rangeless_tip,
    )
    assert rehydrated.projected[0].reason == "rehydrated"

    old_store = JsonlHistoryStore(tmp_path / "old-session", local_writes=True)
    old_tip = old_store.append(
        {"kind": "message", "message": {"role": "user", "content": "old"}}
    )
    old_initial = ContextProjector().project(
        session_id="old-session",
        context_builder=ContextBuilder(old_store),
        expected=(rehydrate_context,),
        branch_tip=old_tip,
    )
    assert old_initial.projected[0].reason == "initial"


@pytest.mark.asyncio
async def test_workspace_failure_is_not_covered_by_sandbox_description(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    agents = workspace / "AGENTS.md"
    agents.write_text("UNREADABLE", encoding="utf-8")
    fs = _RejectingInstructionFileSystem(agents, "permission-denied")
    config = replace(
        _config(workspace),
        host_file_system=fs,
        workspace_file_system=fs,
    )
    builder = PromptBuilder()
    prompt = builder.build_prompt(
        mode=MODES[ModeId.EXECUTING],
        instruction_config=config,
    )
    assert prompt.assemble_context is not None

    assembly = await builder.assemble(
        prompt.assemble_context,
        services=ContextServices(
            sandbox_agents_md=_constant_fetcher("UNRELATED SANDBOX BODY"),
        ),
    )
    context = _merged_instructions(assembly)

    assert isinstance(context.result, Unavailable)
    assert context.result.error_code == "agent-instructions-read-failed"


@pytest.mark.asyncio
async def test_template_render_failure_only_source_is_unavailable(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    solution = tmp_path / "solution"
    solution.mkdir()
    (solution / "AGENTS.md.j2").write_text(
        "{{ missing_template_value }}",
        encoding="utf-8",
    )
    config = replace(_config(workspace), solution_root=solution)
    builder = PromptBuilder()
    prompt = builder.build_prompt(
        mode=MODES[ModeId.EXECUTING],
        instruction_config=config,
    )
    assert prompt.assemble_context is not None

    assembly = await builder.assemble(prompt.assemble_context)
    context = _merged_instructions(assembly)

    assert isinstance(context.result, Unavailable)
    assert context.result.error_code == "agent-instructions-render-failed"


@pytest.mark.asyncio
async def test_transient_failure_with_normal_source_is_unavailable_without_partial_snapshot(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    nested = workspace / "nested"
    nested.mkdir(parents=True)
    (workspace / ".git").mkdir()
    unreadable = workspace / "AGENTS.md"
    unreadable.write_text("UNREADABLE ROOT", encoding="utf-8")
    (nested / "AGENTS.md").write_text("VALID NESTED RULE", encoding="utf-8")
    fs = _RejectingInstructionFileSystem(unreadable, "read-failed:5")
    config = replace(
        _config(workspace),
        host_file_system=fs,
        workspace_file_system=fs,
        workspace_cwd=nested,
    )
    builder = PromptBuilder()
    prompt = builder.build_prompt(
        mode=MODES[ModeId.EXECUTING],
        instruction_config=config,
    )
    assert prompt.assemble_context is not None

    assembly = await builder.assemble(prompt.assemble_context)
    context = _merged_instructions(assembly)

    assert isinstance(context.result, Unavailable)
    assert context.result.error_code == "agent-instructions-read-failed"


@pytest.mark.asyncio
async def test_all_structurally_rejected_sources_are_absent(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    nested = workspace / "nested"
    nested.mkdir(parents=True)
    (workspace / ".git").mkdir()
    (workspace / "AGENTS.md").symlink_to(workspace / "missing.md")
    (nested / "AGENTS.md").mkdir()
    builder = PromptBuilder()
    prompt = builder.build_prompt(
        mode=MODES[ModeId.EXECUTING],
        instruction_config=replace(_config(workspace), workspace_cwd=nested),
    )
    assert prompt.assemble_context is not None

    assembly = await builder.assemble(prompt.assemble_context)
    context = _merged_instructions(assembly)

    assert isinstance(context.result, Absent)


@pytest.mark.asyncio
async def test_solution_instruction_render_failure_is_unavailable(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()

    def fail_solution_render(_context: Any) -> str:
        raise RuntimeError("render unavailable")

    monkeypatch.setattr(
        "blade_agent.host.solutions.prompt_contribution."
        "render_solution_instruction_body",
        fail_solution_render,
    )
    builder = PromptBuilder()
    prompt = builder.build_prompt(
        mode=MODES[ModeId.EXECUTING],
        instruction_config=_config(workspace),
    )
    assert prompt.assemble_context is not None

    assembly = await builder.assemble(prompt.assemble_context)
    context = _merged_instructions(assembly)

    assert isinstance(context.result, Unavailable)
    assert context.result.error_code == "agent-instructions-render-failed"


@pytest.mark.asyncio
async def test_dangling_candidate_keeps_other_agent_instructions_present(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    nested = workspace / "nested"
    nested.mkdir(parents=True)
    (workspace / ".git").mkdir()
    (workspace / "AGENTS.md").symlink_to(workspace / "missing.md")
    (nested / "AGENTS.md").write_text("VALID NESTED RULE", encoding="utf-8")

    builder = PromptBuilder()
    config = replace(_config(workspace), workspace_cwd=nested)
    prompt = builder.build_prompt(
        mode=MODES[ModeId.EXECUTING],
        cwd=str(nested),
        user_workspace=workspace,
        instruction_config=config,
    )
    assert prompt.assemble_context is not None
    assembly = await builder.assemble(prompt.assemble_context)
    context = _merged_instructions(assembly)

    assert isinstance(context.result, Present)
    assert "VALID NESTED RULE" in str(context.result.value.content)
    assert "missing.md" not in str(context.result.value.content)
    sources = context.result.value.display["sources"]
    assert isinstance(sources, list)
    assert any(
        source.get("rejection_reason") == "dangling-link"
        and source.get("adopted") is False
        for source in sources
    )


@pytest.mark.asyncio
async def test_agent_instructions_tool_change_waits_for_next_user_input(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    agents = workspace / "AGENTS.md"
    agents.write_text("BEFORE TOOL", encoding="utf-8")
    builder = PromptBuilder()
    projector = ContextProjector()
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    context_builder = ContextBuilder(store)
    _, first_context = await _agent_context(builder, workspace)
    first = projector.project(
        session_id="session-1",
        context_builder=context_builder,
        expected=(first_context,),
        branch_tip=None,
    )
    tip = _append_projection(store, first.history_entries, None)
    user_id = store.append(
        {"kind": "message", "message": {"role": "user", "content": "update"}},
        branch_tip=tip,
    )
    assistant_id = store.append(
        {
            "kind": "message",
            "message": {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "id": "call-1",
                        "type": "function",
                        "function": {"name": "Write", "arguments": "{}"},
                    }
                ],
            },
        },
        branch_tip=user_id,
    )
    tool_id = store.append(
        {
            "kind": "message",
            "message": {
                "role": "tool",
                "tool_call_id": "call-1",
                "content": "done",
            },
        },
        branch_tip=assistant_id,
    )
    agents.write_text("AFTER TOOL", encoding="utf-8")

    chain_after_tool = store.entries(branch_tip=tool_id)
    assert not any(
        entry.get("kind") == "context"
        and "AFTER TOOL" in entry.get("message", {}).get("content", "")
        for entry in chain_after_tool
    )

    _, changed_context = await _agent_context(builder, workspace)
    assert isinstance(changed_context.result, Present)
    assert "AFTER TOOL" in changed_context.result.value.content
    changed = projector.project(
        session_id="session-1", context_builder=context_builder,
        expected=(changed_context,), branch_tip=tool_id,
    )
    assert changed.projected[0].reason == "changed"
    assert "AFTER TOOL" in changed.history_entries[0]["data"]["full_content"]


@pytest.mark.asyncio
async def test_main_and_child_agent_instructions_are_context_only(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "AGENTS.md").write_text("SHARED RULE", encoding="utf-8")
    builder = PromptBuilder()

    for is_child in (False, True):
        result, context = await _agent_context(
            builder, workspace, is_child=is_child
        )
        assert "SHARED RULE" not in result.system_prompt
        assert isinstance(context.result, Present)
        assert "SHARED RULE" in str(context.result.value.content)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("solution_id", "role_id", "system_rule", "business_marker"),
    [
        (
            "night_build",
            "default",
            "你只应在明确理解用户意图后才执行破坏性操作",
            "你是 Night Build 运维助手",
        ),
    ],
)
async def test_audited_solution_safety_rules_remain_system_enforced(
    solution_id: str,
    role_id: str,
    system_rule: str,
    business_marker: str,
) -> None:
    builder = PromptBuilder()
    solution = SolutionRegistry.scan_builtin().get(solution_id)
    result = builder.build_prompt(
        mode=MODES[ModeId.EXECUTING],
        solution=solution,
        biz_role_id=role_id,
    )
    assert system_rule in result.system_prompt
    assert business_marker not in result.system_prompt
    assert result.assemble_context is not None
    assembly = await builder.assemble(result.assemble_context)
    instructions = _merged_instructions(assembly)
    assert isinstance(instructions.result, Present)
    assert business_marker in str(instructions.result.value.content)


@pytest.mark.asyncio
async def test_unreadable_workspace_file_only_fails_its_own_atom(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """一份文件读不了，只让它所属的那个原子 Unavailable。

    拆分前任何一个 scope 读失败都会让整块说明 Unavailable，把还能读的
    home 和 Solution 说明一起拖下水。
    """
    home = tmp_path / "home"
    (home / ".agents").mkdir(parents=True)
    (home / ".agents" / "AGENTS.md").write_text("READABLE HOME", encoding="utf-8")
    monkeypatch.setenv("HOME", str(home))

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    agents = workspace / "AGENTS.md"
    agents.write_text("UNREADABLE WORKSPACE", encoding="utf-8")
    fs = _RejectingInstructionFileSystem(agents, "permission-denied")
    config = replace(
        _config(workspace),
        host_file_system=fs,
        workspace_file_system=fs,
        home_root=home,
        home_file_system=LocalInstructionFileSystem(),
        home_visible_root="/root",
    )

    builder = PromptBuilder()
    prompt = builder.build_prompt(
        mode=MODES[ModeId.EXECUTING],
        instruction_config=config,
    )
    assert prompt.assemble_context is not None
    assembly = await builder.assemble(prompt.assemble_context)
    by_name = {item.name: item.result for item in assembly.contexts}

    workspace_result = by_name["agent-instructions-workspace-files"]
    assert isinstance(workspace_result, Unavailable)
    assert workspace_result.error_code == "agent-instructions-read-failed"

    home_result = by_name["agent-instructions-home"]
    assert isinstance(home_result, Present)
    assert "READABLE HOME" in str(home_result.value.content)


@pytest.mark.asyncio
async def test_role_render_failure_keeps_other_scopes_available(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """角色模板渲染失败不能连累已经读好的 home 与 workspace 说明。

    早期实现在这里直接 return，导致另外两个原子看到空内容返回 Absent，
    于是用户的全局说明和项目说明被投影成 removed——比不修更糟。
    """
    home = tmp_path / "home"
    (home / ".agents").mkdir(parents=True)
    (home / ".agents" / "AGENTS.md").write_text("HOME SURVIVES", encoding="utf-8")
    monkeypatch.setenv("HOME", str(home))

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "AGENTS.md").write_text("WORKSPACE SURVIVES", encoding="utf-8")

    config = replace(
        _config(workspace),
        home_root=home,
        home_file_system=LocalInstructionFileSystem(),
        home_visible_root="/root",
    )

    def _boom(_context: object) -> str:
        raise RuntimeError("role template is broken")

    monkeypatch.setattr(
        "blade_agent.host.solutions.prompt_contribution.render_solution_instruction_body",
        _boom,
    )

    builder = PromptBuilder()
    prompt = builder.build_prompt(
        mode=MODES[ModeId.EXECUTING],
        solution=SolutionRegistry.scan_builtin().get("skill_editor"),
        biz_role_id="default",
        instruction_config=config,
    )
    assert prompt.assemble_context is not None
    assembly = await builder.assemble(prompt.assemble_context)
    by_name = {item.name: item.result for item in assembly.contexts}

    assert isinstance(by_name["agent-instructions-solution"], Unavailable)

    home_result = by_name["agent-instructions-home"]
    assert isinstance(home_result, Present)
    assert "HOME SURVIVES" in str(home_result.value.content)

    workspace_result = by_name["agent-instructions-workspace-files"]
    assert isinstance(workspace_result, Present)
    assert "WORKSPACE SURVIVES" in str(workspace_result.value.content)
    assert isinstance(by_name["agent-instructions-workspace"], Absent)


@pytest.mark.parametrize("temporary", [False, True], ids=["user-home", "batch"])
@pytest.mark.parametrize("remote", [False, True], ids=["docker", "bss"])
def test_shared_sandbox_instructions_use_safe_host_reader(tmp_path: Path, temporary: bool, remote: bool) -> None:
    from blade_agent.host.instructions.discovery import discover_instruction_files
    from blade_agent.host.instructions.reader import read_instruction_files

    home = tmp_path / "alice"
    project = home / "work" / "project"
    project.mkdir(parents=True)
    instruction_home = project / ".root" if temporary and not remote else home
    (instruction_home / ".agents").mkdir(parents=True)
    (instruction_home / ".agents" / "AGENTS.md").write_text("global instructions")
    (project / "AGENTS.md").write_text("project instructions")
    provider = SimpleNamespace(_user_home_host_path=None if temporary and not remote else home, remote_filesystem=remote, _is_persistent=not temporary, root=project, CONTAINER_SESSION_DIR="/root/work/project", cold_agents_md=lambda: "image instructions")
    runtime = SimpleNamespace(sandbox=SimpleNamespace(provider=provider), run_command=lambda *a, **k: pytest.fail("Context started a sandbox"))
    manager = SimpleNamespace(workspace_display_path=lambda _: "/root/work/project")
    config, _ = build_instruction_inputs(
        session_id="alice-session", session_manager=manager,
        workspace=SimpleNamespace(runtime_home="/root", tool_cwd="/root/work/project"), runtime=runtime,
    )
    documents = read_instruction_files(discover_instruction_files(config).candidates).documents
    assert [(d.scope, d.content) for d in documents] == [("home", "global instructions"), ("workspace", "project instructions")]
    assert config.workspace_root == project
    assert config.workspace_visible_root == "/root/work/project"

    other = tmp_path / "bob"
    other.mkdir()
    (other / "AGENTS.md").write_text("private instructions")
    (project / "AGENTS.md").unlink()
    (project / "AGENTS.md").symlink_to(other / "AGENTS.md")
    documents = read_instruction_files(discover_instruction_files(config).candidates).documents
    assert [d.content for d in documents] == ["global instructions"]


@pytest.mark.asyncio
@pytest.mark.parametrize("role_id", ["main", "worker"])
@pytest.mark.parametrize("failure", ["cwd-mismatch", "runtime-error"])
async def test_role_snapshot_survives_external_discovery_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, role_id: str, failure: str,
) -> None:
    solution_root = tmp_path / "session-solution"
    role_root = solution_root / "roles" / role_id
    role_root.mkdir(parents=True)
    marker = f"PA_{role_id.upper()}_RULE: send_user_message before delegate_task"
    (role_root / "AGENTS.md.j2").write_text(marker)
    workspace = tmp_path / "group"
    workspace.mkdir()
    fs = LocalInstructionFileSystem()
    calls = 0

    async def runtime_read(_self: Any, **_kwargs: Any) -> Any:
        nonlocal calls
        calls += 1
        raise OSError("runtime unavailable")

    monkeypatch.setattr(RuntimeInstructionFileSystem, "batch_discover_and_read", runtime_read)
    runtime_fs = RuntimeInstructionFileSystem(SimpleNamespace())
    config = InstructionDiscoveryConfig(
        host_file_system=fs,
        workspace_file_system=fs if failure == "cwd-mismatch" else runtime_fs,
        home_file_system=fs if failure == "cwd-mismatch" else runtime_fs,
        home_root=None if failure == "cwd-mismatch" else Path("/root"),
        solution_root=solution_root, role_root=role_root,
        workspace_root=workspace,
        workspace_cwd=tmp_path / "wrong-group" if failure == "cwd-mismatch" else workspace,
    )
    builder = PromptBuilder()
    prior = {}
    for _turn in range(2):
        prompt = builder.build_prompt(
            mode=MODES[ModeId.EXECUTING], instruction_config=config, biz_role_id=role_id,
        )
        assert prompt.assemble_context is not None
        assembly = await builder.assemble(prompt.assemble_context, prior=prior)
        atoms = {item.name: item for item in assembly.contexts}
        role = atoms["agent-instructions-solution"]
        assert isinstance(role.result, Present)
        assert marker in role.result.value.content
        workspace_result = atoms["agent-instructions-workspace-files"].result
        assert isinstance(workspace_result, Unavailable)
        assert workspace_result.error_code == {
            "cwd-mismatch": "agent-instructions-read-failed",
            "runtime-error": "agent-instructions-discovery-failed",
        }[failure]
        from blade_agent.host.prompting.types import PriorContext
        prior = {role.name: PriorContext(value=role.result.value, content=role.result.value.content, model_visible=True)}
    assert calls == (0 if failure == "cwd-mismatch" else 2)


@pytest.mark.asyncio
async def test_role_and_external_sources_keep_one_rendering_budget(tmp_path: Path) -> None:
    home = tmp_path / "home"
    workspace = home / "project"
    solution = tmp_path / "solution"
    role = solution / "roles" / "main"
    (home / ".agents").mkdir(parents=True)
    workspace.mkdir()
    role.mkdir(parents=True)
    for file in [home / ".agents" / "AGENTS.md", workspace / "AGENTS.md",
                 solution / "AGENTS.md.j2", role / "AGENTS.md.j2"]:
        file.write_text("x" * (48 * 1024))
    fs = LocalInstructionFileSystem()
    config = replace(_config(workspace), home_root=home, home_file_system=fs,
                     solution_root=solution, role_root=role)
    builder = PromptBuilder()
    prompt = builder.build_prompt(mode=MODES[ModeId.EXECUTING], instruction_config=config)
    assert prompt.assemble_context is not None
    loaded = await contribution_module._load_instructions(prompt.assemble_context)
    combined = contribution_module.wrap_instruction_blocks(loaded.blocks)
    assert len(combined.encode()) <= renderer_module.MAX_AGENT_INSTRUCTIONS_BYTES
    assert [block.scope for block in loaded.blocks] == ["home", "solution", "solution-role"]
    assert loaded.diagnostics[loaded.blocks[-1].diagnostic_index].truncated
    assert any(d.scope == "workspace" and not d.adopted and d.truncated for d in loaded.diagnostics)


@pytest.mark.asyncio
async def test_local_timeout_does_not_cancel_other_instruction_consumers(monkeypatch):
    entered, release = asyncio.Event(), asyncio.Event()
    loaded = contribution_module._LoadedInstructions()
    calls = 0

    async def load(context):
        nonlocal calls
        calls += 1
        entered.set()
        await release.wait()
        return loaded

    monkeypatch.setattr(contribution_module, "_load_instructions", load)
    context = SimpleNamespace(shared={})
    first = asyncio.create_task(contribution_module._shared_instructions(context))
    await entered.wait()
    second = asyncio.create_task(contribution_module._shared_instructions(context))
    try:
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(first, 0)
        release.set()
        assert await second is loaded
        assert calls == 1
    finally:
        release.set()
        await asyncio.gather(first, second, return_exceptions=True)
