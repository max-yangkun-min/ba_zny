from __future__ import annotations

import asyncio
import json
import threading
from datetime import date
from pathlib import Path
from types import SimpleNamespace

import pytest

from blade_agent.core.runtime.types import ToolSpec
from blade_agent.host.network_env import NetworkEnv, ServiceInfo
from blade_agent.host.orchestrator.prompt import DEFAULT_BASE_PROMPT, PromptBuilder
from blade_agent.host.prompting.assembler import (
    PromptAssembler,
    load_context_for_snapshot,
)
from blade_agent.host.prompting.bootstrap import build_prompt_registry
from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.prompting.types import (
    Absent,
    AssembleContext,
    AssembledPrompt,
    ContextLoadContext,
    ContextServices,
    ContextSource,
    ContextValue,
    Present,
    Unavailable,
)
from blade_agent.host.sessions import MODES, ModeId
from blade_agent.host.sessions.templates import SessionTemplate, TemplateId
from blade_agent.host.solutions import Solution, compile_template


STAGE1_SNAPSHOT_PATH = (
    Path(__file__).parent / "snapshots" / "prompt_assembly_stage1.json"
)
STAGE5_SNAPSHOT_PATH = (
    Path(__file__).parent / "snapshots" / "prompt_assembly_stage5.json"
)
STAGE7_SNAPSHOT_PATH = (
    Path(__file__).parent / "snapshots" / "prompt_assembly_stage7.json"
)
CHILD_SKILL_LAYER = "<skill-context>\nGolden child skill body.\n</skill-context>"


def _golden_inputs() -> tuple[PromptBuilder, dict[str, object], Solution, SessionTemplate]:
    builder = PromptBuilder(
        network_env_getter=lambda: NetworkEnv.INTERNATIONAL,
        services_getter=lambda: [
            ServiceInfo(
                name="Blade Hub",
                url="https://hub.example.test",
                online=True,
                description="技能注册中心",
            )
        ],
        agent_name="Golden Agent",
        agent_identity="Golden identity.",
    )
    tools = [
        ToolSpec(
            name="file_ops:Read",
            display_name="读取文件",
            description="读取文件内容",
            parameters={},
        ),
        ToolSpec(
            name="builtin:update_plan",
            display_name="更新计划",
            description="更新任务计划",
            parameters={},
        ),
        ToolSpec(
            name="search:WebSearch",
            display_name="联网搜索",
            description="搜索公开资料",
            parameters={},
        ),
    ]
    skills = [
        SimpleNamespace(
            skill_id="golden-skill",
            description="Golden skill description",
            md_path="/root/.agents/skills/golden-skill/SKILL.md",
            source_kind="container",
        )
    ]
    solution = Solution(
        manifest_id="golden-solution",
        name="Golden Solution",
        version="1.2.3",
        layout_type="solution-app",
        source_dir=Path("/tmp/golden-solution"),
        compiled_template=compile_template(
            "Golden solution prompt for {{ solution.id }} in {{ mode.id }} at {{ workspace_dir }}.",
            name="golden-solution",
        ),
    )
    template = SessionTemplate(
        id=TemplateId.SHIP_ATTACK,
        title="Legacy Ship Attack",
        prompt="Legacy ship_attack prompt text.",
    )
    common: dict[str, object] = {
        "session_id": "golden-session",
        "user_id": "golden@example.test",
        "base_prompt": "Golden base prompt.",
        "tools": tools,
        "skills": skills,
        "today": date(2026, 8, 17),
        "cwd": "$HOME/golden-workspace",
        "runtime_home": "/root",
        "path_namespace": "sandbox",
        "user_workspace": Path("/tmp/golden-workspace"),
        "session_skill_root": Path("/tmp/golden-skills"),
        "session_skill_display_root": "/root/.agents/skills",
        "compaction_enabled": True,
        "sandbox_ports": (
            {
                "container_port": 21000,
                "host_port": 31000,
                "access_url": "https://golden.example.test",
            },
        ),
    }
    return builder, common, solution, template


def _golden_services() -> ContextServices:
    """Fetchers for the dynamic Contexts that used to ride on ``build_prompt``."""

    async def user_profile(_ctx: ContextLoadContext) -> str:
        return "<user-profile>Golden user profile.</user-profile>"

    async def environment_keys(_ctx: ContextLoadContext) -> tuple[str, ...]:
        return ("GOLDEN_API_TOKEN", "REPORT_REGION")

    async def workspace_tree(_ctx: ContextLoadContext) -> SimpleNamespace:
        return SimpleNamespace(
            tree=".\n├── input.csv\n└── reports/",
            scan_failed=False,
        )

    async def sandbox_agents_md(_ctx: ContextLoadContext) -> str:
        return "Golden sandbox AGENTS body."

    return ContextServices(
        user_profile=user_profile,
        environment_keys=environment_keys,
        workspace_tree=workspace_tree,
        sandbox_agents_md=sandbox_agents_md,
    )


def _context_content(assembly: AssembledPrompt, name: str) -> str:
    item = next(item for item in assembly.contexts if item.name == name)
    assert isinstance(item.result, Present), name
    content = item.result.value.content
    assert isinstance(content, str), name
    return content


@pytest.mark.parametrize(
    ("snapshot_name", "overrides"),
    [
        (
            "main_executing_non_headless_without_solution",
            {"mode": MODES[ModeId.EXECUTING]},
        ),
        (
            "main_planning_headless_without_solution",
            {
                "mode": MODES[ModeId.PLANNING],
                "headless": True,
                "output_schema": {
                    "type": "object",
                    "properties": {"answer": {"type": "string"}},
                },
            },
        ),
        (
            "main_executing_headless_with_solution",
            {
                "mode": MODES[ModeId.EXECUTING],
                "solution": "solution",
                "biz_role_id": "default",
                "headless": True,
                "output_schema": {"type": "object", "required": ["answer"]},
            },
        ),
        (
            "main_planning_non_headless_with_solution",
            {
                "mode": MODES[ModeId.PLANNING],
                "solution": "solution",
                "biz_role_id": "default",
            },
        ),
        (
            "child_executing_non_headless_with_solution_and_skill_layer",
            {
                "mode": MODES[ModeId.EXECUTING],
                "solution": "solution",
                "biz_role_id": "default",
                "is_child_agent": True,
                "child_skill_layer": CHILD_SKILL_LAYER,
            },
        ),
        (
            "child_planning_headless_without_solution_and_skill_layer",
            {
                "mode": MODES[ModeId.PLANNING],
                "is_child_agent": True,
                "headless": True,
                "output_schema": {"type": "string"},
                "child_skill_layer": CHILD_SKILL_LAYER,
            },
        ),
        (
            "main_executing_legacy_session_template",
            {
                "mode": MODES[ModeId.EXECUTING],
                "template": "template",
            },
        ),
    ],
)
def test_prompt_assembly_matches_stage7_golden(
    snapshot_name: str, overrides: dict[str, object]
) -> None:
    builder, common, solution, template = _golden_inputs()
    resolved = {
        key: (
            solution
            if value == "solution"
            else template
            if value == "template"
            else value
        )
        for key, value in overrides.items()
    }
    expected = json.loads(STAGE7_SNAPSHOT_PATH.read_text(encoding="utf-8"))[
        snapshot_name
    ]

    result = builder.build_prompt(**common, **resolved)  # type: ignore[arg-type]

    assert result.system_prompt == expected
    assert result.assembly is not None
    assert result.assembly.system_prompt == expected
    assert [trace.name for trace in result.assembly.trace.system_sections] == [
        "platform:base",
        "agent:identity",
        "solution:legacy-template",
        "solution:night-build-safety",
        "mode:current",
        "tools:guidance",
        "compaction:archive-guidance",
        "headless:contract",
        "solution:app-ui",
        "child-agent:skill-layer",
    ]
    # 用户偏好改成运行期加载的 Context，不再进系统提示词。
    assert "Golden user profile." not in result.system_prompt


def test_stage7_golden_removes_all_agents_bodies_from_system() -> None:
    stage5 = json.loads(STAGE5_SNAPSHOT_PATH.read_text(encoding="utf-8"))
    stage7 = json.loads(STAGE7_SNAPSHOT_PATH.read_text(encoding="utf-8"))
    for name, prompt in stage7.items():
        assert "Golden sandbox AGENTS body." not in prompt
        assert "Golden solution prompt" not in prompt
        assert '<agents-md source="sandbox">' not in prompt
        assert '<agents-md source="solution"' not in prompt
        if name == "main_executing_legacy_session_template":
            assert "Legacy ship_attack prompt text." in prompt
        assert prompt != stage5[name]


@pytest.mark.asyncio
async def test_stage7_agents_changes_do_not_change_main_or_child_system_prompt() -> None:
    builder = PromptBuilder()
    common = {
        "mode": MODES[ModeId.EXECUTING],
        "base_prompt": "base",
        "cwd": "$HOME/workspace",
    }

    async def first_agents(_ctx: ContextLoadContext) -> str:
        return "first AGENTS body"

    async def second_agents(_ctx: ContextLoadContext) -> str:
        return "second AGENTS body"

    for is_child in (False, True):
        built = builder.build_prompt(**common, is_child_agent=is_child)
        assert built.assemble_context is not None
        first = await builder.assemble(
            built.assemble_context,
            services=ContextServices(sandbox_agents_md=first_agents),
        )
        second = await builder.assemble(
            built.assemble_context,
            services=ContextServices(sandbox_agents_md=second_agents),
        )
        assert first.system_prompt == second.system_prompt
        # 差异只落在 Context 里，系统提示词一个字节都不动。
        assert "first AGENTS body" in _context_content(first, "sandbox-description")
        assert "second AGENTS body" in _context_content(second, "sandbox-description")


def test_stage5_golden_explicitly_removes_root_dynamic_system_fragments() -> None:
    stage1 = json.loads(STAGE1_SNAPSHOT_PATH.read_text(encoding="utf-8"))
    stage5 = json.loads(STAGE5_SNAPSHOT_PATH.read_text(encoding="utf-8"))
    root_name = "main_executing_non_headless_without_solution"
    child_names = (
        "child_executing_non_headless_with_solution_and_skill_layer",
        "child_planning_headless_without_solution_and_skill_layer",
    )
    # stage1 是冻结的历史快照，标记用它当时的写法（那时还叫 runtime-context）。
    removed_markers = (
        "<available_skills>",
        "<workspace-info>",
        "# 工作区目录结构",
        "<runtime-context>",
        "<environment-variables>",
        "# currentDate",
    )

    assert stage1[root_name] != stage5[root_name]
    for marker in removed_markers:
        assert marker in stage1[root_name]
        assert marker not in stage5[root_name]
    for child_name in child_names:
        assert stage5[child_name] == stage1[child_name]


@pytest.mark.asyncio
async def test_stage5_moves_original_dynamic_text_into_contexts() -> None:
    builder, common, _, _ = _golden_inputs()
    result = builder.build_prompt(
        **common,  # type: ignore[arg-type]
        mode=MODES[ModeId.EXECUTING],
    )
    assert result.assemble_context is not None

    assembly = await builder.assemble(
        result.assemble_context,
        services=_golden_services(),
    )
    contexts = {item.name: item.result for item in assembly.contexts}

    assert isinstance(contexts["skill-catalog"], Present)
    skill_content = contexts["skill-catalog"].value.content
    assert isinstance(skill_content, str)
    assert '<skill id="golden-skill"' in skill_content
    # 拆分后每段动态文本各归一个原子，不再挤在同一个 Context 里。
    for name, marker in (
        ("platform-network-reach", "<network-reach>"),
        ("runtime-web-capabilities", "<web-capabilities>"),
        ("runtime-working-directory", "<workspace-info>"),
        ("workspace-directory-tree", "# 工作区目录结构"),
        ("runtime-environment-variables", "<environment-variables>"),
        ("date-info", "# currentDate"),
        ("user-profile", "Golden user profile."),
    ):
        assert isinstance(contexts[name], Present), name
        content = contexts[name].value.content
        assert isinstance(content, str)
        assert marker in content, name


def test_stage5_system_prompt_is_stable_across_dynamic_runtime_changes() -> None:
    network_env = [NetworkEnv.OFFLINE]
    services = [
        ServiceInfo(
            name="Blade Hub",
            url="https://hub.example.test",
            online=True,
            description="技能注册中心",
        )
    ]
    builder = PromptBuilder(
        network_env_getter=lambda: network_env[0],
        services_getter=lambda: list(services),
    )
    tools = [
        ToolSpec(
            name="file_ops:Read",
            display_name="读取文件",
            description="读取文件内容",
            parameters={},
        )
    ]
    first = builder.build_prompt(
        mode=MODES[ModeId.EXECUTING],
        base_prompt="stable base",
        tools=tools,
        skills=[
            SimpleNamespace(
                skill_id="first-skill",
                description="first",
                md_path="/root/.agents/skills/first/SKILL.md",
                source_kind="container",
            )
        ],
        cwd="$HOME/first",
        sandbox_ports=(
            {
                "container_port": 21000,
                "host_port": 21000,
                "access_url": "https://first.example.test",
            },
        ),
        today=date(2026, 8, 17),
    )
    network_env[0] = NetworkEnv.INTERNATIONAL
    services.clear()
    second = builder.build_prompt(
        mode=MODES[ModeId.EXECUTING],
        base_prompt="stable base",
        tools=tools,
        skills=[],
        cwd="$HOME/second",
        sandbox_ports=(
            {
                "container_port": 22000,
                "host_port": 22000,
                "access_url": "https://second.example.test",
            },
        ),
        today=date(2026, 8, 18),
    )

    assert second.system_prompt == first.system_prompt


def test_stage5_keeps_stable_skill_guidance_in_system_prompt() -> None:
    result = PromptBuilder().build_prompt(
        mode=MODES[ModeId.EXECUTING],
        base_prompt=DEFAULT_BASE_PROMPT,
        skills=[
            SimpleNamespace(
                skill_id="dynamic-skill",
                description="dynamic",
                md_path="/skills/dynamic/SKILL.md",
                source_kind="container",
            )
        ],
    )

    assert "## 工作流程" in result.system_prompt
    assert "## 技能执行原则" in result.system_prompt
    assert "\n<available_skills>\n" not in result.system_prompt


def test_registry_has_independent_namespaces_and_rejects_duplicates() -> None:
    async def absent(_context: AssembleContext) -> Absent:
        return Absent()

    registry = PromptRegistry()
    registry.section(name="same", order=100, render=lambda _context: "section")
    registry.context(name="same", order=100, render=absent)

    with pytest.raises(ValueError, match="duplicate System Section"):
        registry.section(name="same", order=200, render=lambda _context: "duplicate")
    with pytest.raises(ValueError, match="duplicate User Context"):
        registry.context(name="same", order=200, render=absent)


@pytest.mark.parametrize("order", [1.0, float("inf"), True, "100"])
def test_registry_rejects_non_integer_order(order: object) -> None:
    with pytest.raises(TypeError, match="finite integer"):
        PromptRegistry().section(
            name="invalid",
            order=order,  # type: ignore[arg-type]
            render=lambda _context: "",
        )


def test_registry_freezes_and_sorts_by_order_then_name() -> None:
    registry = PromptRegistry()
    registry.section(name="z", order=100, render=lambda _context: "z")
    registry.section(name="b", order=50, render=lambda _context: "b")
    registry.section(name="a", order=100, render=lambda _context: "a")
    registry.freeze()

    assert [section.name for section in registry.sections()] == ["b", "a", "z"]
    with pytest.raises(RuntimeError, match="frozen"):
        registry.section(name="late", order=200, render=lambda _context: "late")


def test_prompt_builder_composes_registry_once(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import blade_agent.host.orchestrator.prompt as prompt_module

    calls = 0
    original = prompt_module.build_prompt_registry

    def counting_build_prompt_registry(**kwargs: object) -> PromptRegistry:
        nonlocal calls
        calls += 1
        return original(**kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(
        prompt_module,
        "build_prompt_registry",
        counting_build_prompt_registry,
    )
    builder = PromptBuilder()

    builder.build_prompt(
        mode=MODES[ModeId.EXECUTING],
        base_prompt="first",
    )
    builder.build_prompt(
        mode=MODES[ModeId.PLANNING],
        base_prompt="second",
    )

    assert calls == 1


def test_all_registered_sections_render_from_assemble_context_only() -> None:
    from blade_agent.host.orchestrator.chat_types import WorkspaceRuntimeContext

    registry = build_prompt_registry(
        agent_name="Registry Test Agent",
        agent_identity="Registry identity.",
    )
    context = AssembleContext(
        session_id="registry-session",
        user_id="user@example.test",
        loop_name="root",
        is_child_agent=False,
        mode=MODES[ModeId.EXECUTING],
        solution=None,
        biz_role_id=None,
        template=None,
        base_prompt="registry base",
        tools=(),
        skills=(),
        session_skill_root=None,
        session_skill_display_root=None,
        child_skill_layer=None,
        compaction_enabled=True,
        headless=True,
        output_schema={"type": "object"},
        workspace=WorkspaceRuntimeContext(
            host_path=Path("."),
            tool_cwd="$HOME/workspace",
            lease_binding="",
            validate_host_path=False,
            runtime_home="/root",
        ),
        sandbox_ports=(),
        network_env=NetworkEnv.OFFLINE,
        services=(),
        current_date=date(2026, 8, 17),
    )

    sections = registry.sections()
    rendered = [section.render(context) for section in sections]

    assert registry.frozen is True
    # 11 → 10：用户偏好 user:profile 迁到运行期加载的 Context，不再是 System Section。
    assert len(sections) == 10
    assert len(rendered) == 10
    assert all(getattr(section.render, "__closure__", None) is None for section in sections)
    context_names = [item.name for item in registry.contexts()]
    # 前四个是历史身份的墓碑：老会话据此撤回旧快照，新会话下它们恒为
    # Absent、不产生任何条目。前三个是拆分前的混合快照，最后一个是聊天项目
    # 改名分组之前的名字。见 builtin/retired_contexts.py。
    assert context_names[:4] == [
        "agent-instructions",
        "runtime-context",
        "workspace-context",
        "agent-instructions-chat-project",
    ]
    assert context_names[4:] == [
        "platform-services",
        "platform-network-reach",
        "platform-online-services",
        "date-info",
        "sandbox-description",
        "runtime-web-capabilities",
        "runtime-environment-variables",
        "runtime-working-directory",
        "chat-group-workspace",
        "chat-group-assets",
            "agent-instructions-solution",
            "runtime-connected-computers",
            "runtime-plugin-mcp-capabilities",
            "chat-room",
            "external-channel",
            "knowledge-base-notes",
            "topic-asset-references",
            "application-runtime",
            "mcp-app-context",
            "agent-instructions-home",
        "agent-instructions-workspace",
        "agent-instructions-workspace-files",
        "agent-instructions-chat-group",
        "skill-catalog",
        "workspace-directory-tree",
        "memory",
        "skill-recommendations",
        "user-profile",
    ]
    # 变化速度分组不变量：慢(100s) < 中(300s) < 快(500s)；用户偏好整轮运行固定，
    # 单独放在 1400 号段。
    # 新增原子选错号段会让稳定内容跟着快变化的一起挪位置，前缀缓存失效。
    bands = [
        item.order // 100
        for item in registry.contexts()[4:]
    ]
    assert bands == sorted(bands)
    assert set(bands) <= {1, 3, 5, 14}


@pytest.mark.asyncio
async def test_assembler_renders_contexts_and_trace_end_to_end() -> None:
    _, _, _, template = _golden_inputs()
    captured_context: AssembleContext | None = None
    registry = PromptRegistry()

    def capture(context: AssembleContext) -> str:
        nonlocal captured_context
        captured_context = context
        return "  system  "

    async def present(_context: AssembleContext) -> Present:
        return Present(
            ContextValue(
                content="context body",
                source=ContextSource(kind="test", form="snapshot", key="baseline"),
                display={"title": "Test"},
            )
        )

    async def absent(_context: AssembleContext) -> Absent:
        return Absent()

    async def unavailable(_context: AssembleContext) -> Unavailable:
        return Unavailable(error_code="temporary")

    registry.section(name="capture", order=100, render=capture)
    registry.section(name="empty", order=200, render=lambda _context: "  ")
    registry.context(name="present", order=50, render=present)
    registry.context(name="z-unavailable", order=100, render=unavailable)
    registry.context(name="a-absent", order=100, render=absent)
    from blade_agent.host.orchestrator.chat_types import WorkspaceRuntimeContext

    context = AssembleContext(
        session_id="session",
        user_id=None,
        loop_name="root",
        is_child_agent=False,
        mode=MODES[ModeId.EXECUTING],
        solution=None,
        biz_role_id=None,
        template=template,
        base_prompt="base",
        tools=(),
        skills=(),
        session_skill_root=None,
        session_skill_display_root=None,
        child_skill_layer=None,
        compaction_enabled=False,
        headless=False,
        output_schema=None,
        workspace=WorkspaceRuntimeContext(
            host_path=Path("."),
            tool_cwd="$HOME/workspace",
            lease_binding="",
            validate_host_path=False,
        ),
        sandbox_ports=(),
        network_env=NetworkEnv.OFFLINE,
        services=(),
        current_date=date(2026, 8, 17),
    )

    assembly = await PromptAssembler(registry).assemble(context)

    assert captured_context is context
    assert assembly.system_prompt == "system"
    assert assembly.contexts[0].result == await present(context)
    assert [item.name for item in assembly.contexts] == [
        "present",
        "a-absent",
        "z-unavailable",
    ]
    assert [item.status for item in assembly.trace.system_sections] == [
        "included",
        "skipped",
    ]
    assert [item.status for item in assembly.trace.contexts] == [
        "present",
        "absent",
        "unavailable",
    ]
    assert [item.chars for item in assembly.trace.contexts] == [
        len("context body"),
        0,
        0,
    ]
    assert (
        assembly.trace.contexts[0].source_kind,
        assembly.trace.contexts[0].source_form,
        assembly.trace.contexts[0].source_key,
    ) == ("test", "snapshot", "baseline")
    assert all(
        (item.source_kind, item.source_form, item.source_key) == (None, None, None)
        for item in assembly.trace.contexts[1:]
    )
    assert assembly.trace.contexts[-1].error_code == "temporary"


@pytest.mark.asyncio
async def test_assembler_runs_sync_context_renderer_off_event_loop() -> None:
    builder, common, _, _ = _golden_inputs()
    prompt = builder.build_prompt(
        **common,  # type: ignore[arg-type]
        mode=MODES[ModeId.EXECUTING],
    )
    assert prompt.assemble_context is not None
    assert prompt.assembly is not None

    renderer_started = threading.Event()
    release_renderer = threading.Event()

    def sync_renderer(_context: AssembleContext) -> Absent:
        renderer_started.set()
        if not release_renderer.wait(timeout=1):
            raise TimeoutError("event loop did not release sync renderer")
        return Absent()

    async def advance_event_loop() -> None:
        await asyncio.sleep(0.01)
        assert renderer_started.is_set()
        release_renderer.set()

    registry = PromptRegistry()
    registry.context(name="sync", order=100, render=sync_renderer)
    assembler = PromptAssembler(registry)

    assembly, _ = await asyncio.gather(
        assembler.assemble_contexts(
            load_context_for_snapshot(prompt.assemble_context),
            system=prompt.assembly,
        ),
        advance_event_loop(),
    )

    assert isinstance(assembly.contexts[0].result, Absent)
