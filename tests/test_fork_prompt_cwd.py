from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

import blade_agent.host._engine_helpers as helpers_module
from blade_agent.core.runtime.types import AgentLoopResult, ToolCallContext
from blade_agent.host.orchestrator import PromptBuildResult, PromptBuilder
from blade_agent.host.sessions import SessionManager
from blade_agent.host.tool_host.fork import ForkRequest


class _RecordingPromptBuilder:
    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []
        self._builder = PromptBuilder()

    def build_prompt(self, **kwargs: Any) -> PromptBuildResult:
        self.calls.append(kwargs)
        return self._builder.build_prompt(**kwargs)


class _ToolRegistryStub:
    def list_tools(self) -> list[Any]:
        return []

    def to_llm_schema(self) -> list[Any]:
        return []

    async def call_tool(self, *args: Any, **kwargs: Any) -> Any:  # pragma: no cover
        raise NotImplementedError

    def resolve_from_llm(self, name: str) -> str:
        return name


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("sandbox_enabled", "expected_prompt_cwd"),
    [
        pytest.param(False, None, id="host"),
        pytest.param(True, "/workspace", id="sandbox"),
    ],
)
async def test_spawn_fork_agent_injects_workspace_info_and_keeps_child_context_on_user_workspace(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    *,
    sandbox_enabled: bool,
    expected_prompt_cwd: str | None,
) -> None:
    session_manager = SessionManager(tmp_path / "workspace", default_model="session-model")
    session_id = "session-1"
    session_manager.create_session(session_id, "intent")
    user_workspace = session_manager.user_workspace(session_id)
    prompt_builder = _RecordingPromptBuilder()
    tool_registry = _ToolRegistryStub()
    captured: dict[str, Any] = {}

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured.update(kwargs)
        return AgentLoopResult(output="done", turns_used=1)

    monkeypatch.setattr(helpers_module, "agent_loop", fake_agent_loop)

    request = ForkRequest(
        description="子任务",
        prompt="处理日志",
        skill_id=None,
        context=ToolCallContext(
            session_id=session_id,
            loop_name="root",
            cwd=str(user_workspace),
            mode="executing",
            max_turns=7,
        ),
        tool_registry=tool_registry,
        max_turns=7,
    )

    result = await helpers_module.spawn_fork_agent(
        request=request,
        session_manager=session_manager,
        skill_registry=type("SkillRegistryStub", (), {"get_body": staticmethod(lambda skill_id: "")})(),
        prompt_builder=prompt_builder,
        llm=object(),
        event_handler=None,
        sandbox_enabled=sandbox_enabled,
    )

    assert result.output == "done"
    assert len(prompt_builder.calls) == 1
    prompt_kwargs = prompt_builder.calls[0]
    assert prompt_kwargs["sandbox_enabled"] is sandbox_enabled
    if expected_prompt_cwd is None:
        assert prompt_kwargs["cwd"] == str(user_workspace)
        assert "<workspace-info>" in captured["system_prompt"]
        assert f"当前工作目录: {user_workspace}" in captured["system_prompt"]
        assert "Docker 沙盒" not in captured["system_prompt"]
    else:
        assert prompt_kwargs["cwd"] == expected_prompt_cwd
        assert "<workspace-info>" in captured["system_prompt"]
        assert f"当前工作目录: {expected_prompt_cwd}" in captured["system_prompt"]
        assert "Docker 沙盒" in captured["system_prompt"]

    child_context = captured["context"]
    assert child_context.cwd == str(user_workspace)
    assert child_context.max_turns == 7
