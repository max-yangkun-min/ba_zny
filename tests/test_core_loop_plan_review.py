"""Plan review scheduling tests for agent_loop, split from test_core_loop.py."""

from __future__ import annotations

from typing import Any

import pytest

from blade_agent.core.hooks import HookResult, HookRunner
from blade_agent.core.runtime.loop import agent_loop
from blade_agent.core.runtime.types import LLMRequestConfig, ToolCallContext, ToolResult


# ---------------------------------------------------------------------------
# Helpers (duplicated from test_core_loop.py to keep files independent)
# ---------------------------------------------------------------------------


class _FakeLLM:
    def __init__(self, responses: list[Any]) -> None:
        self._responses = list(responses)
        self._index = 0
        self.complete_calls: list[list[dict[str, Any]]] = []
        self.prepare_calls: list[list[dict[str, Any]]] = []

    def prepare_history(
        self,
        messages: list[dict[str, Any]],
        *,
        config: LLMRequestConfig | None = None,
    ) -> list[dict[str, Any]]:
        del config
        self.prepare_calls.append([dict(item) for item in messages])
        return [dict(item) for item in messages]

    async def complete(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]] | None = None,
        config: LLMRequestConfig | None = None,
        on_delta: Any = None,
        on_reasoning_delta: Any = None,
        on_tool_call_created: Any = None,
    ) -> dict[str, Any]:
        del tools, config, on_delta, on_reasoning_delta
        self.complete_calls.append([dict(item) for item in messages])
        if self._index >= len(self._responses):
            idx = len(self._responses) - 1
        else:
            idx = self._index
        response = self._responses[idx]
        self._index += 1
        if isinstance(response, BaseException):
            raise response
        if callable(response):
            response = response(messages)
        if on_tool_call_created and response.get("tool_calls"):
            for tool_call in response["tool_calls"]:
                on_tool_call_created(tool_call)
        return dict(response)

    @property
    def default_model(self) -> str:
        return "fake-model"


class _ToolCaller:
    def __init__(self, fn: Any) -> None:
        self._fn = fn
        self.calls: list[tuple[str, dict[str, Any]]] = []

    async def __call__(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: ToolCallContext | None = None,
    ) -> ToolResult:
        del context
        self.calls.append((tool_name, arguments))
        result = self._fn(tool_name, arguments)
        return result


class _PlanTracker:
    def __init__(self) -> None:
        self.scheduled: list[dict[str, Any]] = []
        self.finalized = False
        self.finalize_conversation: list[dict[str, Any]] | None = None

    def schedule_update(
        self,
        conversation: list[dict[str, Any]],
        *,
        loop_name: str = "root",
        trigger_tool: str = "",
    ) -> None:
        self.scheduled.append({"loop_name": loop_name, "trigger_tool": trigger_tool})

    async def finalize(self, *, conversation: list[dict[str, Any]], final_output: str = "") -> None:
        del final_output
        self.finalized = True
        self.finalize_conversation = list(conversation)


class _StopDenyOnceHookRunner(HookRunner):
    def __init__(self, reason: str) -> None:
        super().__init__([])
        self._reason = reason
        self.calls = 0

    async def check_stop(self, _ctx: Any, _last_text: str) -> HookResult:
        self.calls += 1
        if self.calls == 1:
            return HookResult(decision="deny", reason=self._reason)
        return HookResult()


class _BackgroundFollowUpManager:
    def __init__(self, completed_tasks: list[dict[str, Any]]) -> None:
        self._completed_tasks = list(completed_tasks)
        self._pending: list[dict[str, Any]] = []
        self._running = True
        self.wait_calls = 0

    def drain_completed(self) -> list[dict[str, Any]]:
        completed = list(self._pending)
        self._pending.clear()
        return completed

    def has_running(self) -> bool:
        return self._running

    async def wait_for_completion(self, *, timeout: float | None = None) -> bool:
        del timeout
        self.wait_calls += 1
        self._running = False
        self._pending = list(self._completed_tasks)
        return True


def _context() -> ToolCallContext:
    return ToolCallContext(
        session_id="session-1",
        loop_name="root",
        cwd="/tmp/workspace",
    )


# ---------------------------------------------------------------------------
# Tests
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_agent_loop_skips_plan_review_on_normal_return_to_avoid_double_finalize() -> None:
    """正常返回时不触发 schedule_update，由 finalize._final_pass 兜底，避免双重 LLM 调用。"""
    tracker = _PlanTracker()
    long_text = "已完成步骤。" * 50
    llm = _FakeLLM([{"role": "assistant", "content": long_text}])

    result = await agent_loop(
        llm=llm,
        llm_config=None,
        system_prompt="system prompt",
        history=[{"role": "user", "content": "继续"}],
        tool_specs=[],
        call_tool=_ToolCaller(lambda *_args: ToolResult(output="unused")),
        resolve_tool_name=lambda name: name,
        context=_context(),
        plan_progress_tracker=tracker,
    )

    assert result.output == long_text
    assert tracker.scheduled == []  # finalize handles this, no extra schedule_update


@pytest.mark.asyncio
async def test_agent_loop_extracts_text_from_content_blocks() -> None:
    """text block 格式的 content 也能正确提取为 last_output。"""
    tracker = _PlanTracker()
    long_text = "已完成步骤。" * 50
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": [{"type": "text", "text": long_text}],
            }
        ]
    )

    result = await agent_loop(
        llm=llm,
        llm_config=None,
        system_prompt="system prompt",
        history=[{"role": "user", "content": "继续"}],
        tool_specs=[],
        call_tool=_ToolCaller(lambda *_args: ToolResult(output="unused")),
        resolve_tool_name=lambda name: name,
        context=_context(),
        plan_progress_tracker=tracker,
    )

    assert result.output == long_text
    assert tracker.scheduled == []  # normal return defers to finalize


@pytest.mark.asyncio
async def test_agent_loop_schedules_plan_review_before_stop_hook_continue() -> None:
    tracker = _PlanTracker()
    long_text = "已完成步骤。" * 50
    llm = _FakeLLM(
        [
            {"role": "assistant", "content": long_text},
            {"role": "assistant", "content": "继续处理下一步"},
        ]
    )

    result = await agent_loop(
        llm=llm,
        llm_config=None,
        system_prompt="system prompt",
        history=[{"role": "user", "content": "继续"}],
        tool_specs=[],
        call_tool=_ToolCaller(lambda *_args: ToolResult(output="unused")),
        resolve_tool_name=lambda name: name,
        context=_context(),
        hook_runner=_StopDenyOnceHookRunner("继续"),
        plan_progress_tracker=tracker,
        max_turns=2,
    )

    assert result.output == "继续处理下一步"
    assert tracker.scheduled == [{"loop_name": "root", "trigger_tool": "text_output"}]


@pytest.mark.asyncio
async def test_agent_loop_schedules_plan_review_before_background_follow_up_continue() -> None:
    tracker = _PlanTracker()
    long_text = "已完成步骤。" * 50
    llm = _FakeLLM(
        [
            {"role": "assistant", "content": long_text},
            {"role": "assistant", "content": "后台已收尾"},
        ]
    )
    bg_manager = _BackgroundFollowUpManager(
        [
            {
                "task_id": "bg-1",
                "description": "生成报告",
                "status": "done",
            }
        ]
    )

    result = await agent_loop(
        llm=llm,
        llm_config=None,
        system_prompt="system prompt",
        history=[{"role": "user", "content": "继续"}],
        tool_specs=[],
        call_tool=_ToolCaller(lambda *_args: ToolResult(output="unused")),
        resolve_tool_name=lambda name: name,
        context=ToolCallContext(
            session_id="session-1",
            loop_name="root",
            cwd="/tmp/workspace",
            drain_background_tasks=bg_manager.drain_completed,
        ),
        plan_progress_tracker=tracker,
        max_turns=2,
    )

    assert result.output == "后台已收尾"
    assert tracker.scheduled == [{"loop_name": "root", "trigger_tool": "text_output"}]
