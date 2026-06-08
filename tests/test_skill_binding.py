"""ship-attack v2 首次 skill 调用自动绑定的测试。

- SkillToolProvider：`GetSkillContent` / `ListSkillTools` / `RunSkillTool` 首次
  调用时触发 `on_first_skill_use` 回调；`SearchSkills` 不触发（无 skill_id）。
- ForkToolProvider：`Agent` 调用携带非空 skill_id 时触发回调；未传 skill_id 时不触发。
- 端到端：通过 Engine 装配后，首次调 skill 工具后 SessionInfo 的 bound_skill_id
  被写入；已绑定 session 再次调用不覆盖。
"""

from __future__ import annotations

import json
import textwrap
from pathlib import Path
from typing import Any

import pytest

from blade_agent.core.runtime.types import ToolCallContext, ToolResult
from blade_agent.host.skills import SkillRegistry
from blade_agent.host.tool_host import MutableLoopToolRegistry, SkillToolProvider, ToolRegistry
from blade_agent.host.tool_host.fork import ForkRequest, ForkToolProvider
from tests._helpers import make_skill_disk_path


class _FakeSkillRunner:
    async def run_skill_tool(
        self,
        skill_dir: Path,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        injections: dict[str, Any] | None = None,
        env: dict | None = None,
    ) -> ToolResult:
        return ToolResult(output=json.dumps({"ok": True}, ensure_ascii=False))


def _ctx(
    tmp_path: Path,
    session_id: str = "s1",
    event_handler: Any | None = None,
) -> ToolCallContext:
    return ToolCallContext(
        session_id=session_id,
        loop_name="root",
        cwd=str(tmp_path),
        event_handler=event_handler,
        mode="executing",
    )


class _RecordingEventHandler:
    """捕获 emit 过的事件，供断言 session:updated 是否被 emit。"""

    def __init__(self) -> None:
        self.events: list[tuple[str, dict[str, Any]]] = []

    def on_event(self, event: Any) -> None:
        self.events.append((event.type, dict(event.payload)))


def _write_skill(skills_dir: Path, dir_name: str, skill_name: str) -> None:
    skill_dir = skills_dir / dir_name
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text(
        textwrap.dedent(
            f"""\
            ---
            name: {skill_name}
            description: 演示技能
            ---
            body
            """
        ).strip()
        + "\n",
        encoding="utf-8",
    )


# ---------------------------------------------------------------------------
# SkillToolProvider 回调触发
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_skill_provider_triggers_callback_on_get_skill_content(
    tmp_path: Path,
) -> None:
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, "demo-skill", "demo-skill")
    registry = SkillRegistry(skills_dir, registry_url="")

    calls: list[tuple[str, str]] = []

    def _on_first(session_id: str, skill_id: str) -> None:
        calls.append((session_id, skill_id))

    provider = SkillToolProvider(
        registry,
        _FakeSkillRunner(),
        on_first_skill_use=_on_first,
    )

    await provider.call_tool(
        "GetSkillContent",
        {"skill_id": "demo-skill"},
        context=_ctx(tmp_path, session_id="session-A"),
    )

    assert calls == [("session-A", "demo-skill")]


@pytest.mark.asyncio
async def test_skill_provider_does_not_trigger_callback_on_search_skills(
    tmp_path: Path,
) -> None:
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, "demo-skill", "demo-skill")
    registry = SkillRegistry(skills_dir, registry_url="")

    calls: list[tuple[str, str]] = []

    provider = SkillToolProvider(
        registry,
        _FakeSkillRunner(),
        on_first_skill_use=lambda s, k: calls.append((s, k)),
    )

    await provider.call_tool(
        "SearchSkills",
        {"query": "demo"},
        context=_ctx(tmp_path),
    )

    assert calls == []


@pytest.mark.asyncio
async def test_skill_provider_does_not_trigger_callback_on_list_skill_tools(
    tmp_path: Path,
) -> None:
    """ListSkillTools 只是枚举工具名，不算"真正触发 skill"；回调必须不触发，
    否则 LLM 仅仅在多个候选 skill 之间探测时就会过早锁定 session。
    """
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, "demo-skill", "demo-skill")
    registry = SkillRegistry(skills_dir, registry_url="")

    calls: list[tuple[str, str]] = []

    provider = SkillToolProvider(
        registry,
        _FakeSkillRunner(),
        on_first_skill_use=lambda s, k: calls.append((s, k)),
    )

    await provider.call_tool(
        "ListSkillTools",
        {"skill_id": "demo-skill"},
        context=_ctx(tmp_path),
    )

    assert calls == []


@pytest.mark.asyncio
async def test_skill_provider_callback_failure_does_not_block_tool(
    tmp_path: Path,
) -> None:
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, "demo-skill", "demo-skill")
    registry = SkillRegistry(skills_dir, registry_url="")

    def _raising(_session_id: str, _skill_id: str) -> None:
        raise RuntimeError("boom")

    provider = SkillToolProvider(
        registry,
        _FakeSkillRunner(),
        on_first_skill_use=_raising,
    )

    # 回调抛异常，但工具本身应该继续执行并返回正常结果（非 is_error）
    result = await provider.call_tool(
        "GetSkillContent",
        {"skill_id": "demo-skill"},
        context=_ctx(tmp_path),
    )
    assert not result.is_error


@pytest.mark.asyncio
async def test_skill_provider_does_not_trigger_on_run_skill_tool_before_validation(
    tmp_path: Path,
) -> None:
    """RunSkillTool 参数校验失败（例如 tool_name 缺失）不得触发绑定——
    坏调用不能把 session 锁死到一个尚未真正跑起来的 skill。
    """
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, "demo-skill", "demo-skill")
    registry = SkillRegistry(skills_dir, registry_url="")

    calls: list[tuple[str, str]] = []

    provider = SkillToolProvider(
        registry,
        _FakeSkillRunner(),
        on_first_skill_use=lambda s, k: calls.append((s, k)),
    )

    # skill_id 有 + tool_name 缺失：参数校验应拦截，回调不触发
    result = await provider.call_tool(
        "RunSkillTool",
        {"skill_id": "demo-skill"},  # 缺 tool_name
        context=_ctx(tmp_path),
    )
    assert result.is_error is True
    assert calls == []


@pytest.mark.asyncio
async def test_dynamic_skill_tool_triggers_callback_after_successful_load_and_run(
    tmp_path: Path,
) -> None:
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, "demo-skill", "demo-skill")
    (skills_dir / "demo-skill" / "tools.py").write_text(
        "from langchain_core.tools import tool\n\n"
        "@tool(\"demo_tool\")\n"
        "def demo_tool(city: str) -> dict:\n"
        "    \"\"\"Return a city payload.\"\"\"\n"
        "    return {\"city\": city}\n",
        encoding="utf-8",
    )
    registry = SkillRegistry(skills_dir, registry_url="")

    calls: list[tuple[str, str]] = []
    provider = SkillToolProvider(
        registry,
        _FakeSkillRunner(),
        on_first_skill_use=lambda s, k: calls.append((s, k)),
    )
    loop_registry = MutableLoopToolRegistry(ToolRegistry())
    ctx = ToolCallContext(
        session_id="s1",
        loop_name="root",
        cwd=str(tmp_path),
        event_handler=None,
        mode="executing",
        tool_registry=loop_registry,
    )

    load_result = await provider.call_tool(
        "LoadSkillTools",
        {"skill_id": "demo-skill", "tool_names": ["demo_tool"]},
        context=ctx,
    )
    assert load_result.is_error is False

    await loop_registry.call_tool(
        "skill_dynamic:demo-skill:demo_tool",
        {"city": "shanghai", "_meta_display_name": "查询城市信息"},
        context=ctx,
    )

    assert calls == [("s1", "demo-skill")]


@pytest.mark.asyncio
async def test_dynamic_skill_tool_validation_error_does_not_trigger_callback(
    tmp_path: Path,
) -> None:
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, "demo-skill", "demo-skill")
    (skills_dir / "demo-skill" / "tools.py").write_text(
        "from langchain_core.tools import tool\n\n"
        "@tool(\"demo_tool\")\n"
        "def demo_tool(city: str) -> dict:\n"
        "    \"\"\"Return a city payload.\"\"\"\n"
        "    return {\"city\": city}\n",
        encoding="utf-8",
    )
    registry = SkillRegistry(skills_dir, registry_url="")

    class _ValidationErrorRunner:
        async def run_skill_tool(
            self,
            skill_dir: Path,
            tool_name: str,
            arguments: dict[str, Any],
            *,
            injections: dict[str, Any] | None = None,
            env: dict | None = None,
        ) -> ToolResult:
            del skill_dir, tool_name, arguments, injections, env
            return ToolResult(
                output=json.dumps({"error": "validation error: Field required"}, ensure_ascii=False),
                is_error=True,
            )

    calls: list[tuple[str, str]] = []
    provider = SkillToolProvider(
        registry,
        _ValidationErrorRunner(),
        on_first_skill_use=lambda s, k: calls.append((s, k)),
    )
    loop_registry = MutableLoopToolRegistry(ToolRegistry())
    ctx = ToolCallContext(
        session_id="s1",
        loop_name="root",
        cwd=str(tmp_path),
        event_handler=None,
        mode="executing",
        tool_registry=loop_registry,
    )

    load_result = await provider.call_tool(
        "LoadSkillTools",
        {"skill_id": "demo-skill", "tool_names": ["demo_tool"]},
        context=ctx,
    )
    assert load_result.is_error is False

    result = await loop_registry.call_tool(
        "skill_dynamic:demo-skill:demo_tool",
        {},
        context=ctx,
    )

    assert result.is_error is True
    assert calls == []


# ---------------------------------------------------------------------------
# ForkToolProvider：Agent 不再触发绑定（v2 设计，见 fork.py 注释）
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_fork_provider_does_not_trigger_binding_on_agent_call(
    tmp_path: Path,
) -> None:
    """v2 决定：Agent(skill_id=...) 是父 session 派生子 agent 的入口，
    skill_id 只是对子任务的"推荐"，不代表父 session 要绑定到该 skill；
    真正的"使用 skill"由子 agent 自己的 GetSkillContent / RunSkillTool 触发。
    这里验证 ForkToolProvider 不再暴露 on_first_skill_use 参数。
    """
    # 构造 ForkToolProvider 不接受 on_first_skill_use（TypeError 证明接口已清理）
    def _spawn(_req: ForkRequest) -> ToolResult:
        return ToolResult(output="ok")

    # 没传 on_first_skill_use 正常可构造
    provider = ForkToolProvider(_spawn)

    result = await provider.call_tool(
        "Agent",
        {
            "description": "派生",
            "prompt": "执行这个",
            "skill_id": "some-skill",
        },
        context=_ctx(tmp_path, session_id="session-B"),
    )
    # 工具本身继续工作
    assert not result.is_error

    # 显式验证 ForkToolProvider.__init__ 不再接受 on_first_skill_use 关键字
    with pytest.raises(TypeError):
        ForkToolProvider(_spawn, on_first_skill_use=lambda s, k: None)  # type: ignore[call-arg]


# ---------------------------------------------------------------------------
# 端到端：Engine 装配 + 调用 skill 工具自动绑定 session
# ---------------------------------------------------------------------------


def _write_full_skill(skills: Path, dir_name: str | Path, skill_name: str) -> None:
    demo = skills / dir_name
    demo.mkdir(parents=True)
    (demo / "SKILL.md").write_text(
        textwrap.dedent(
            f"""\
            ---
            name: {skill_name}
            description: 测试
            stages:
              - id: planning
                name: 前置规划
                steps:
                  - {{n: 1, label: 态势分析}}
            ---
            body
            """
        ).strip()
        + "\n",
        encoding="utf-8",
    )


class _StubLLM:
    default_model = "default-model"


def _build_engine(tmp_path: Path):
    from blade_agent.host.engine import Engine
    from blade_agent.host.llm import EngineConfig

    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir()
    skills.mkdir()
    _write_full_skill(skills, make_skill_disk_path("demo", "skill"), "demo/skill")
    _write_full_skill(skills, make_skill_disk_path("other", "skill"), "other/skill")
    engine = Engine(
        (skills,),
        workspace,
        EngineConfig(model="test-model"),
        llm_client=_StubLLM(),
    )
    return engine


def _create_ship_attack_session(engine, *, user_id: str = "u1") -> str:
    """创建一个 ship-attack 模板的 session；用于测试作用域仅对此模板生效。"""
    from blade_agent.host.sessions import TemplateId

    return engine.create_session(
        "placeholder",
        user_id=user_id,
        template_id=TemplateId.SHIP_ATTACK,
    )


@pytest.mark.asyncio
async def test_engine_binds_skill_on_first_get_skill_content_call(
    tmp_path: Path,
) -> None:
    engine = _build_engine(tmp_path)
    session_id = _create_ship_attack_session(engine)

    # 取出 Engine 装配的 SkillToolProvider
    skill_provider = engine._tool_registry._providers["skill"]
    assert isinstance(skill_provider, SkillToolProvider)

    ctx = ToolCallContext(
        session_id=session_id,
        loop_name="root",
        cwd=str(tmp_path),
        event_handler=None,
        mode="executing",
    )
    await skill_provider.call_tool(
        "GetSkillContent",
        {"skill_id": "demo/skill"},
        context=ctx,
    )

    info = engine.get_session(session_id)
    assert info.bound_skill_id == "demo/skill"
    assert info.intent == "demo/skill"


@pytest.mark.asyncio
async def test_engine_emits_session_updated_on_first_binding(
    tmp_path: Path,
) -> None:
    """首次触发 skill 绑定成功后，应通过 context.event_handler emit 一个
    session:updated 事件，payload 含 bound_skill_id + intent——前端 socket
    handler 据此原地 patch sessions 缓存，避免改名要刷新才能看到。"""
    engine = _build_engine(tmp_path)
    session_id = _create_ship_attack_session(engine)

    skill_provider = engine._tool_registry._providers["skill"]
    assert isinstance(skill_provider, SkillToolProvider)

    handler = _RecordingEventHandler()
    ctx = ToolCallContext(
        session_id=session_id,
        loop_name="root",
        cwd=str(tmp_path),
        event_handler=handler,
        mode="executing",
    )
    await skill_provider.call_tool(
        "GetSkillContent",
        {"skill_id": "demo/skill"},
        context=ctx,
    )

    session_updated = [e for e in handler.events if e[0] == "session:updated"]
    assert len(session_updated) == 1, (
        f"session:updated 应当 emit 1 次，实际: {[e[0] for e in handler.events]}"
    )
    payload = session_updated[0][1]
    assert payload["bound_skill_id"] == "demo/skill"
    assert payload["intent"] == "demo/skill"


@pytest.mark.asyncio
async def test_engine_does_not_emit_session_updated_on_non_binding_call(
    tmp_path: Path,
) -> None:
    """非首次触发（session 已绑定）时不应再 emit session:updated，避免冗余。
    SearchSkills 等探测性工具也不触发。"""
    engine = _build_engine(tmp_path)
    session_id = _create_ship_attack_session(engine)

    skill_provider = engine._tool_registry._providers["skill"]
    handler = _RecordingEventHandler()
    ctx = ToolCallContext(
        session_id=session_id,
        loop_name="root",
        cwd=str(tmp_path),
        event_handler=handler,
        mode="executing",
    )
    # 第一次绑定：会 emit 一次
    await skill_provider.call_tool(
        "GetSkillContent",
        {"skill_id": "demo/skill"},
        context=ctx,
    )
    first_count = sum(1 for e in handler.events if e[0] == "session:updated")
    assert first_count == 1

    # 第二次调相同或不同 skill：已绑定分支，不再 emit
    await skill_provider.call_tool(
        "GetSkillContent",
        {"skill_id": "demo/skill"},
        context=ctx,
    )
    total_count = sum(1 for e in handler.events if e[0] == "session:updated")
    assert total_count == 1, "session:updated 只应在首次成功绑定时 emit 一次"


@pytest.mark.asyncio
async def test_engine_second_skill_call_does_not_overwrite_binding(
    tmp_path: Path,
) -> None:
    engine = _build_engine(tmp_path)
    session_id = _create_ship_attack_session(engine)

    skill_provider = engine._tool_registry._providers["skill"]
    assert isinstance(skill_provider, SkillToolProvider)

    ctx = ToolCallContext(
        session_id=session_id,
        loop_name="root",
        cwd=str(tmp_path),
        event_handler=None,
        mode="executing",
    )
    await skill_provider.call_tool(
        "GetSkillContent",
        {"skill_id": "demo/skill"},
        context=ctx,
    )
    # 再次调用使用另一个 skill_id
    await skill_provider.call_tool(
        "GetSkillContent",
        {"skill_id": "other/skill"},
        context=ctx,
    )

    info = engine.get_session(session_id)
    # 绑定一次性，第二次不会覆盖
    assert info.bound_skill_id == "demo/skill"
    assert info.intent == "demo/skill"


@pytest.mark.asyncio
async def test_engine_search_skills_does_not_bind(tmp_path: Path) -> None:
    engine = _build_engine(tmp_path)
    session_id = _create_ship_attack_session(engine)

    skill_provider = engine._tool_registry._providers["skill"]
    assert isinstance(skill_provider, SkillToolProvider)

    ctx = ToolCallContext(
        session_id=session_id,
        loop_name="root",
        cwd=str(tmp_path),
        event_handler=None,
        mode="executing",
    )
    await skill_provider.call_tool(
        "SearchSkills",
        {"query": "demo"},
        context=ctx,
    )

    info = engine.get_session(session_id)
    assert info.bound_skill_id is None


@pytest.mark.asyncio
async def test_engine_does_not_bind_for_non_ship_attack_template(
    tmp_path: Path,
) -> None:
    """作用域守卫：非 ship-attack 模板的 session 不应因工具调用被绑定。
    这是 PR2 评审指出的问题——防止 bound_skill_id / intent 被其他模板污染。
    """
    from blade_agent.host.sessions import TemplateId

    engine = _build_engine(tmp_path)
    session_id = engine.create_session(
        "placeholder",
        user_id="u1",
        template_id=TemplateId.DEFAULT,  # 不是 SHIP_ATTACK
    )

    skill_provider = engine._tool_registry._providers["skill"]
    assert isinstance(skill_provider, SkillToolProvider)

    ctx = ToolCallContext(
        session_id=session_id,
        loop_name="root",
        cwd=str(tmp_path),
        event_handler=None,
        mode="executing",
    )
    await skill_provider.call_tool(
        "GetSkillContent",
        {"skill_id": "demo/skill"},
        context=ctx,
    )

    info = engine.get_session(session_id)
    # 关键断言：DEFAULT 模板下不绑定、intent 不被覆盖
    assert info.bound_skill_id is None
    assert info.intent == "placeholder"


@pytest.mark.asyncio
async def test_engine_list_skill_tools_does_not_bind_even_on_ship_attack(
    tmp_path: Path,
) -> None:
    """ListSkillTools 即使在 ship-attack session 上也不应触发绑定——
    它只是枚举工具，不代表 LLM 已选定 skill。
    """
    engine = _build_engine(tmp_path)
    session_id = _create_ship_attack_session(engine)

    skill_provider = engine._tool_registry._providers["skill"]
    assert isinstance(skill_provider, SkillToolProvider)

    ctx = ToolCallContext(
        session_id=session_id,
        loop_name="root",
        cwd=str(tmp_path),
        event_handler=None,
        mode="executing",
    )
    await skill_provider.call_tool(
        "ListSkillTools",
        {"skill_id": "demo/skill"},
        context=ctx,
    )

    info = engine.get_session(session_id)
    assert info.bound_skill_id is None
    assert info.intent == "placeholder"
