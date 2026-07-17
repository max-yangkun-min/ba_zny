from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

import blade_agent.host._engine_helpers as helpers_module
import blade_agent.host._engine_fork_helper as fork_helper_module
from blade_agent.core.runtime.types import AgentLoopResult, ToolCallContext
from blade_agent.host.orchestrator import PromptBuildResult, PromptBuilder
from blade_agent.host.paths import to_display_cwd
from blade_agent.host.sessions import SessionManager
from blade_agent.host.solutions import BizRole, Solution, SolutionRegistry, compile_template
from blade_agent.host.tool_host.fork import ForkRequest

_ = helpers_module


class _RecordingPromptBuilder:
    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []
        self._builder = PromptBuilder()

    def build_prompt(self, **kwargs: Any) -> PromptBuildResult:
        self.calls.append(kwargs)
        return self._builder.build_prompt(**kwargs)


class _ToolRegistryStub:
    def list_tools(self, *, include_providers=None) -> list[Any]:
        return []

    def to_llm_schema(self, *, include_providers=None) -> list[Any]:
        return []

    async def call_tool(self, *args: Any, **kwargs: Any) -> Any:  # pragma: no cover
        raise NotImplementedError

    def resolve_from_llm(self, name: str) -> str:
        return name

    def list_runtime_names(self) -> list[str]:
        return []


@pytest.mark.asyncio
async def test_spawn_fork_agent_uses_project_working_directory_and_preserves_it_for_resume(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    session_manager = SessionManager(tmp_path / "workspace", default_model="session-model")
    session_id = "session-1"
    session_manager.create_session(session_id, "intent", user_id="user-1")
    session_workspace = session_manager.sandbox_workspace_for_session(session_id)
    project_directory = session_manager.local_user_home("user-1") / "factory-project"
    project_directory.mkdir()
    session_manager.set_working_directory(session_id, project_directory)
    working_directory = session_manager.working_directory(session_id)
    prompt_builder = _RecordingPromptBuilder()
    tool_registry = _ToolRegistryStub()
    captured: dict[str, Any] = {}
    pause_states: list[Any] = []

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured.update(kwargs)
        return AgentLoopResult(
            output="waiting",
            turns_used=1,
            finish_reason="paused",
            pause_tool={"tool_call_id": "ask-child-1"},
        )

    monkeypatch.setattr(fork_helper_module, "agent_loop", fake_agent_loop)

    request = ForkRequest(
        description="子任务",
        prompt="处理日志",
        skill_id=None,
        context=ToolCallContext(
            session_id=session_id,
            loop_name="root",
            cwd=str(working_directory),
            mode="executing",
            max_turns=7,
        ),
        tool_registry=tool_registry,
        max_turns=7,
    )

    result = await fork_helper_module.spawn_fork_agent(
        request=request,
        session_manager=session_manager,
        skill_registry=type("SkillRegistryStub", (), {"get_body": staticmethod(lambda skill_id: "")})(),
        solution_registry=SolutionRegistry.scan_builtin(),
        prompt_builder=prompt_builder,
        llm=object(),
        event_handler=None,
        on_child_pause=pause_states.append,
    )

    assert result.output == "waiting"
    assert len(prompt_builder.calls) == 1
    prompt_kwargs = prompt_builder.calls[0]
    assert prompt_kwargs["cwd"] == to_display_cwd(working_directory, home_alias=True)
    assert prompt_kwargs["user_workspace"] == working_directory
    assert prompt_kwargs["skill_workspace"] == session_workspace
    assert "<workspace-info>" in captured["system_prompt"]
    assert f"当前工作目录: {prompt_kwargs['cwd']}" in captured["system_prompt"]
    assert "Docker 沙盒" in captured["system_prompt"]
    assert prompt_kwargs["solution"].id == "general_chat"
    assert "你是一个智能助手" in captured["system_prompt"]

    child_context = captured["context"]
    assert child_context.cwd == str(working_directory)
    assert child_context.max_turns == 7
    assert len(pause_states) == 1
    assert pause_states[0].cwd == str(working_directory)


@pytest.mark.asyncio
async def test_spawn_fork_agent_uses_session_setup_snapshot_prompt(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    session_manager = SessionManager(tmp_path / "workspace", default_model="session-model")
    session_id = "session-1"
    session_manager.create_session(
        session_id,
        "intent",
        solution_id="product-dev",
        biz_role_id="frontend",
    )
    session_manager.write_session_setup_snapshot(
        session_id,
        {
            "solution_id": "product-dev",
            "biz_role_id": "frontend",
            "biz_role_name": "前端开发",
            "role_setup_dir": str(tmp_path / "roles" / "frontend"),
            "prompt_source": "snapshot frontend prompt",
        },
    )
    solution = Solution(
        id="product-dev",
        name="产品开发",
        version="0.1.0",
        layout_type="default",
        source_dir=tmp_path,
        compiled_template=compile_template("solution prompt", name="solution"),
        roles=(
            BizRole(
                id="frontend",
                name="前端开发",
                setup_dir=tmp_path / "roles" / "frontend",
                compiled_template=compile_template("live frontend prompt", name="frontend"),
            ),
        ),
    )
    prompt_builder = _RecordingPromptBuilder()
    captured: dict[str, Any] = {}

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured.update(kwargs)
        return AgentLoopResult(output="done", turns_used=1)

    monkeypatch.setattr(fork_helper_module, "agent_loop", fake_agent_loop)

    request = ForkRequest(
        description="子任务",
        prompt="处理日志",
        skill_id=None,
        context=ToolCallContext(
            session_id=session_id,
            loop_name="root",
            cwd=str(session_manager.user_workspace(session_id)),
            mode="executing",
            max_turns=7,
        ),
        tool_registry=_ToolRegistryStub(),
        max_turns=7,
    )

    result = await fork_helper_module.spawn_fork_agent(
        request=request,
        session_manager=session_manager,
        skill_registry=type("SkillRegistryStub", (), {"get_body": staticmethod(lambda skill_id: "")})(),
        solution_registry=type("SolutionRegistryStub", (), {"get": staticmethod(lambda solution_id: solution)})(),
        prompt_builder=prompt_builder,
        llm=object(),
        event_handler=None,
    )

    assert result.output == "done"
    assert prompt_builder.calls[0]["biz_role_id"] == "frontend"
    assert "snapshot frontend prompt" in captured["system_prompt"]
    assert "live frontend prompt" not in captured["system_prompt"]


@pytest.mark.asyncio
async def test_spawn_fork_agent_renders_sandbox_port_access_urls(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    session_manager = SessionManager(tmp_path / "workspace", default_model="session-model")
    session_id = "session-1"
    session_manager.create_session(session_id, "intent", user_id="user-1")
    # 直接写 SQLite 模拟用户端口块。表已由 create_session 触发的共享
    # engine 建好（含 host_id 分区列），这里只需按当前 host_id 写一行。
    import sqlite3 as _sqlite3

    from blade_agent.host.db import get_host_id

    _db = _sqlite3.connect(str(tmp_path / "workspace" / ".sessions.db"))
    _db.execute(
        "INSERT INTO sandbox_port_pool "
        "(host_id, host_port, user_id, allocated_at) VALUES (?, 21000, 'user-1', 0)",
        (get_host_id(),),
    )
    _db.commit()
    _db.close()
    prompt_builder = _RecordingPromptBuilder()
    captured: dict[str, Any] = {}

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured.update(kwargs)
        return AgentLoopResult(output="done", turns_used=1)

    monkeypatch.setattr(fork_helper_module, "agent_loop", fake_agent_loop)

    request = ForkRequest(
        description="子任务",
        prompt="处理日志",
        skill_id=None,
        context=ToolCallContext(
            session_id=session_id,
            loop_name="root",
            cwd=str(session_manager.user_workspace(session_id)),
            mode="executing",
            max_turns=7,
        ),
        tool_registry=_ToolRegistryStub(),
        max_turns=7,
    )

    result = await fork_helper_module.spawn_fork_agent(
        request=request,
        session_manager=session_manager,
        skill_registry=type("SkillRegistryStub", (), {"get_body": staticmethod(lambda skill_id: "")})(),
        solution_registry=SolutionRegistry.scan_builtin(),
        prompt_builder=prompt_builder,
        llm=object(),
        event_handler=None,
        session_access_host_resolver=lambda sid: SimpleNamespace(
            scheme="https",
            host=f"{sid}.example.com",
        ),
    )

    assert result.output == "done"
    ports = prompt_builder.calls[0]["sandbox_ports"]
    assert ports[0].container_port == 21000
    assert ports[0].host_port == 21000
    assert ports[0].access_url == "https://session-1.example.com:21000"
