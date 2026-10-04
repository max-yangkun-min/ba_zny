"""ship-attack v2 首次 skill 使用自动绑定的测试。

技能调用已迁移到 Blade CLI（`blade skill use/run` → SkillUseService → SkillKernel），
绑定触发点：
- `SkillUseService.use_skill` 成功后触发 `on_first_skill_use` 回调；
- `SkillUseService.run_skill_tool` 成功后触发回调（参数校验失败不触发）；
- `search` 不触发（只是探测，没有选定 skill）。
- ForkToolProvider：Agent 调用不触发绑定（v2 设计，见 fork.py 注释）。
- 端到端：通过 Engine 装配后，首次经 SkillUseService 使用 skill 后 SessionInfo
  的 bound_skill_id 被写入；已绑定 session 再次调用不覆盖。
"""

from __future__ import annotations

import json
import textwrap
from pathlib import Path
from typing import Any

import pytest

from blade_agent.core.runtime.types import ToolCallContext, ToolResult
from blade_agent.host.skills import SkillRegistry
from blade_agent.host.skills.use_service import SkillArgumentError, SkillUseService
from blade_agent.host.tool_host.fork import ForkRequest, ForkToolProvider
from tests._helpers import make_skill_disk_path


class _FakeSkillRunner:
    def __init__(self, output: ToolResult | None = None) -> None:
        self.output = output or ToolResult(
            output=json.dumps({"ok": True}, ensure_ascii=False)
        )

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
        return self.output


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
    (skill_dir / "tools.py").write_text(
        "from langchain_core.tools import tool\n\n"
        "@tool(\"demo_tool\")\n"
        "def demo_tool(city: str) -> dict:\n"
        "    \"\"\"Return a city payload.\"\"\"\n"
        "    return {\"city\": city}\n",
        encoding="utf-8",
    )


def _service(
    tmp_path: Path,
    registry: SkillRegistry,
    runner: _FakeSkillRunner | None = None,
    *,
    on_first_skill_use=None,
) -> SkillUseService:
    return SkillUseService(
        registry,
        runner or _FakeSkillRunner(),
        session_workspace_resolver=lambda _sid: tmp_path,
        session_skill_root_resolver=lambda _sid: tmp_path / ".agents" / "skills",
        on_first_skill_use=on_first_skill_use,
    )


# ---------------------------------------------------------------------------
# SkillUseService 回调触发
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_use_skill_triggers_callback(tmp_path: Path) -> None:
    skills_dir = tmp_path / ".agents" / "skills"
    _write_skill(skills_dir, "demo-skill", "demo-skill")
    registry = SkillRegistry(registry_url="")

    calls: list[tuple[str, str]] = []
    service = _service(
        tmp_path,
        registry,
        on_first_skill_use=lambda s, k: calls.append((s, k)),
    )

    await service.use_skill("session-A", "demo-skill")

    assert calls == [("session-A", "demo-skill")]


@pytest.mark.asyncio
async def test_search_does_not_trigger_callback(tmp_path: Path) -> None:
    skills_dir = tmp_path / ".agents" / "skills"
    _write_skill(skills_dir, "demo-skill", "demo-skill")
    registry = SkillRegistry(registry_url="")

    calls: list[tuple[str, str]] = []
    service = _service(
        tmp_path,
        registry,
        on_first_skill_use=lambda s, k: calls.append((s, k)),
    )

    service.search("s1", "demo")

    assert calls == []


@pytest.mark.asyncio
async def test_callback_failure_does_not_block_use_skill(tmp_path: Path) -> None:
    skills_dir = tmp_path / ".agents" / "skills"
    _write_skill(skills_dir, "demo-skill", "demo-skill")
    registry = SkillRegistry(registry_url="")

    def _raising(_session_id: str, _skill_id: str) -> None:
        raise RuntimeError("boom")

    service = _service(tmp_path, registry, on_first_skill_use=_raising)

    # 回调抛异常，但 use_skill 本身应该继续执行并返回正常结果
    payload = await service.use_skill("s1", "demo-skill")
    assert payload["skill_id"] == "demo-skill"


@pytest.mark.asyncio
async def test_run_skill_tool_triggers_callback_on_success(tmp_path: Path) -> None:
    skills_dir = tmp_path / ".agents" / "skills"
    _write_skill(skills_dir, "demo-skill", "demo-skill")
    registry = SkillRegistry(registry_url="")

    calls: list[tuple[str, str]] = []
    service = _service(
        tmp_path,
        registry,
        on_first_skill_use=lambda s, k: calls.append((s, k)),
    )

    await service.run_skill_tool("s1", "demo-skill", "demo_tool", {"city": "上海"})

    assert calls == [("s1", "demo-skill")]


@pytest.mark.asyncio
async def test_run_skill_tool_argument_error_does_not_trigger_callback(
    tmp_path: Path,
) -> None:
    """tool_name 缺失等参数错误不得触发绑定——
    坏调用不能把 session 锁死到一个尚未真正跑起来的 skill。
    """
    skills_dir = tmp_path / ".agents" / "skills"
    _write_skill(skills_dir, "demo-skill", "demo-skill")
    registry = SkillRegistry(registry_url="")

    calls: list[tuple[str, str]] = []
    service = _service(
        tmp_path,
        registry,
        on_first_skill_use=lambda s, k: calls.append((s, k)),
    )

    with pytest.raises(SkillArgumentError):
        await service.run_skill_tool("s1", "demo-skill", "", {})

    assert calls == []


@pytest.mark.asyncio
async def test_run_skill_tool_validation_error_does_not_trigger_callback(
    tmp_path: Path,
) -> None:
    skills_dir = tmp_path / ".agents" / "skills"
    _write_skill(skills_dir, "demo-skill", "demo-skill")
    registry = SkillRegistry(registry_url="")
    runner = _FakeSkillRunner(
        ToolResult(
            output=json.dumps(
                {"error": "validation error: Field required"}, ensure_ascii=False
            ),
            is_error=True,
        )
    )

    calls: list[tuple[str, str]] = []
    service = _service(
        tmp_path,
        registry,
        runner,
        on_first_skill_use=lambda s, k: calls.append((s, k)),
    )

    with pytest.raises(SkillArgumentError):
        await service.run_skill_tool("s1", "demo-skill", "demo_tool", {})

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
    真正的"使用 skill"由子 agent 自己经 Blade CLI 使用 skill 触发。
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
# 端到端：Engine 装配 + 经 SkillUseService 使用 skill 自动绑定 session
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

        workspace,
        EngineConfig(model="test-model"),
        llm_client=_StubLLM(),
    )
    from tests._helpers.history import bind_offline_history
    bind_offline_history(engine.session_manager)
    return engine


def _create_ship_attack_session(engine, *, user_id: str = "u1") -> str:
    """创建一个 ship-attack 模板的 session；用于测试作用域仅对此模板生效。"""
    from blade_agent.host.sessions import TemplateId

    session_id = engine.create_session(
        "placeholder", user_id=user_id, template_id=TemplateId.SHIP_ATTACK,
    )
    _write_full_skill(engine.session_manager.sandbox_skill_root(session_id), make_skill_disk_path("demo", "skill"), "demo/skill")
    _write_full_skill(engine.session_manager.sandbox_skill_root(session_id), make_skill_disk_path("other", "skill"), "other/skill")
    return session_id


def _engine_skill_service(engine) -> SkillUseService:
    service = engine.skill_use_service
    assert service is not None
    return service


@pytest.mark.usefixtures("offline_model_metadata")
@pytest.mark.asyncio
async def test_engine_binds_skill_on_first_use_skill(tmp_path: Path) -> None:
    engine = _build_engine(tmp_path)
    session_id = _create_ship_attack_session(engine)

    await _engine_skill_service(engine).use_skill(session_id, "demo/skill")

    info = engine.get_session(session_id)
    assert info.bound_skill_id == "demo/skill"
    assert info.intent == "demo/skill"


@pytest.mark.usefixtures("offline_model_metadata")
@pytest.mark.asyncio
async def test_engine_emits_session_updated_on_first_binding(
    tmp_path: Path,
) -> None:
    """首次触发 skill 绑定成功后，应通过会话的 event_handler emit 一个
    session:updated 事件，payload 含 bound_skill_id + intent——前端 socket
    handler 据此原地 patch sessions 缓存，避免改名要刷新才能看到。"""
    engine = _build_engine(tmp_path)
    session_id = _create_ship_attack_session(engine)

    handler = _RecordingEventHandler()
    engine._session_event_handlers[session_id] = handler

    await _engine_skill_service(engine).use_skill(session_id, "demo/skill")

    session_updated = [e for e in handler.events if e[0] == "session:updated"]
    assert len(session_updated) == 1, (
        f"session:updated 应当 emit 1 次，实际: {[e[0] for e in handler.events]}"
    )
    payload = session_updated[0][1]
    assert payload["bound_skill_id"] == "demo/skill"
    assert payload["intent"] == "demo/skill"


@pytest.mark.usefixtures("offline_model_metadata")
@pytest.mark.asyncio
async def test_engine_does_not_emit_session_updated_on_non_binding_call(
    tmp_path: Path,
) -> None:
    """非首次触发（session 已绑定）时不应再 emit session:updated，避免冗余。"""
    engine = _build_engine(tmp_path)
    session_id = _create_ship_attack_session(engine)

    handler = _RecordingEventHandler()
    engine._session_event_handlers[session_id] = handler
    service = _engine_skill_service(engine)

    # 第一次绑定：会 emit 一次
    await service.use_skill(session_id, "demo/skill")
    first_count = sum(1 for e in handler.events if e[0] == "session:updated")
    assert first_count == 1

    # 第二次调相同或不同 skill：已绑定分支，不再 emit
    await service.use_skill(session_id, "demo/skill")
    total_count = sum(1 for e in handler.events if e[0] == "session:updated")
    assert total_count == 1, "session:updated 只应在首次成功绑定时 emit 一次"


@pytest.mark.usefixtures("offline_model_metadata")
@pytest.mark.asyncio
async def test_engine_second_skill_use_does_not_overwrite_binding(
    tmp_path: Path,
) -> None:
    engine = _build_engine(tmp_path)
    session_id = _create_ship_attack_session(engine)
    service = _engine_skill_service(engine)

    await service.use_skill(session_id, "demo/skill")
    # 再次调用使用另一个 skill_id
    await service.use_skill(session_id, "other/skill")

    info = engine.get_session(session_id)
    # 绑定一次性，第二次不会覆盖
    assert info.bound_skill_id == "demo/skill"
    assert info.intent == "demo/skill"


@pytest.mark.usefixtures("offline_model_metadata")
@pytest.mark.asyncio
async def test_engine_search_skills_does_not_bind(tmp_path: Path) -> None:
    engine = _build_engine(tmp_path)
    session_id = _create_ship_attack_session(engine)

    _engine_skill_service(engine).search(session_id, "demo")

    info = engine.get_session(session_id)
    assert info.bound_skill_id is None


@pytest.mark.usefixtures("offline_model_metadata")
@pytest.mark.asyncio
async def test_engine_does_not_bind_for_general_chat_solution(
    tmp_path: Path,
) -> None:
    """作用域守卫：非 ship-attack 模板的 session 不应因使用 skill 被绑定。
    这是 PR2 评审指出的问题——防止 bound_skill_id / intent 被其他模板污染。
    """
    engine = _build_engine(tmp_path)
    session_id = engine.create_session(
        "placeholder",
        user_id="u1",
    )
    _write_full_skill(engine.session_manager.sandbox_skill_root(session_id), make_skill_disk_path("demo", "skill"), "demo/skill")

    await _engine_skill_service(engine).use_skill(session_id, "demo/skill")

    info = engine.get_session(session_id)
    # 关键断言：general_chat Solution 下不绑定、intent 不被覆盖
    assert info.bound_skill_id is None
    assert info.intent == "placeholder"
