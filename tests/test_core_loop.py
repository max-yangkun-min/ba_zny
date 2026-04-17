from __future__ import annotations

import asyncio
import json
from collections.abc import Callable
from typing import Any

import pytest

from blade_agent.core.events import Event
from blade_agent.core.hooks import HookResult
from blade_agent.core.protocols.tool_host import ApprovalDecision, ApprovalResult
from blade_agent.core.runtime.loop import (
    _build_max_turns_summary,
    _parse_arguments,
    _summarize_args,
    agent_loop,
)
from blade_agent.core.runtime.types import LLMRequestConfig, ToolCallContext, ToolResult


class _EventRecorder:
    def __init__(self) -> None:
        self.events: list[Event] = []

    def on_event(self, event: Event) -> None:
        self.events.append(event)


class _FakeLLM:
    def __init__(self, responses: list[Any]) -> None:
        self._responses = list(responses)
        self.complete_calls: list[list[dict[str, Any]]] = []
        self.prepare_calls: list[list[dict[str, Any]]] = []

    async def complete(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]] | None = None,
        config: LLMRequestConfig | None = None,
        on_delta: Callable[[Any], None] | None = None,
        on_reasoning_delta: Callable[[str], None] | None = None,
        on_tool_call_created: Callable[[Any], None] | None = None,
    ) -> dict[str, Any]:
        self.complete_calls.append([dict(item) for item in messages])
        response = self._responses.pop(0)
        if isinstance(response, BaseException):
            raise response
        if callable(response):
            response = response(messages)
        if on_tool_call_created and response.get("tool_calls"):
            for tool_call in response["tool_calls"]:
                on_tool_call_created(tool_call)
        return response

    def prepare_history(
        self,
        messages: list[dict[str, Any]],
        *,
        config: LLMRequestConfig | None = None,
    ) -> list[dict[str, Any]]:
        self.prepare_calls.append([dict(item) for item in messages])
        return [dict(item) for item in messages]

    @property
    def default_model(self) -> str:
        return "fake-model"


class _ToolCaller:
    def __init__(self, result_factory: Callable[[str, dict[str, Any]], ToolResult]) -> None:
        self.calls: list[tuple[str, dict[str, Any], ToolCallContext]] = []
        self._result_factory = result_factory

    async def __call__(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: ToolCallContext,
    ) -> ToolResult:
        self.calls.append((tool_name, dict(arguments), context))
        return self._result_factory(tool_name, arguments)


class _StaticApproval:
    def __init__(self, result: ApprovalResult) -> None:
        self.calls: list[tuple[str, dict[str, Any], ToolCallContext]] = []
        self._result = result

    async def check(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        context: ToolCallContext,
    ) -> ApprovalResult:
        self.calls.append((tool_name, dict(arguments), context))
        return self._result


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


class _StopDenyOnceHookRunner:
    def __init__(self, reason: str) -> None:
        self._reason = reason
        self.calls = 0

    async def check_stop(self, _ctx: Any, _last_text: str) -> HookResult:
        self.calls += 1
        if self.calls == 1:
            return HookResult(decision="deny", reason=self._reason)
        return HookResult()


class _RecordingTracingProvider:
    def __init__(self) -> None:
        self.tool_starts: list[dict[str, Any]] = []
        self.tool_ends: list[dict[str, Any]] = []

    def on_chat_start(self, **_: Any) -> None:
        return None

    def on_chat_end(self, **_: Any) -> None:
        return None

    def on_llm_request(self, **_: Any) -> None:
        return None

    def on_llm_response(self, **_: Any) -> None:
        return None

    def on_llm_error(self, **_: Any) -> None:
        return None

    def on_tool_start(self, **kwargs: Any) -> None:
        self.tool_starts.append(kwargs)

    def on_tool_end(self, **kwargs: Any) -> None:
        self.tool_ends.append(kwargs)

    def get_extra_headers(self, **_: Any) -> dict[str, str]:
        return {}

    def flush(self) -> None:
        return None


def _tool_call(name: str, arguments: dict[str, Any], tool_call_id: str = "tool-1") -> dict[str, Any]:
    return {
        "id": tool_call_id,
        "type": "function",
        "function": {"name": name, "arguments": json.dumps(arguments, ensure_ascii=False)},
    }


def _context(event_handler: _EventRecorder | None = None) -> ToolCallContext:
    return ToolCallContext(
        session_id="session-1",
        loop_name="root",
        cwd="/tmp/workspace",
        event_handler=event_handler,
    )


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


def test_parse_arguments_extracts_json_from_wrapped_text() -> None:
    assert _parse_arguments(
        '这里是参数：\n{"text":"hello","count":1}\n以上是完整 JSON。',
        tool_name="Echo",
    ) == {"text": "hello", "count": 1}


def test_parse_arguments_repairs_tail_truncated_json() -> None:
    assert _parse_arguments('{"text":"hello"', tool_name="Echo") == {"text": "hello"}


def test_parse_arguments_keeps_invalid_mid_json_as_error() -> None:
    result = _parse_arguments('{"text" "hello"}', tool_name="Echo")

    assert isinstance(result, ToolResult)
    assert result.is_error is True
    assert "Invalid arguments for tool 'Echo'" in result.output


def test_summarize_args_handles_empty_non_dict_and_large_values() -> None:
    assert _summarize_args({}) == ""
    assert _summarize_args(["line1\nline2", "`value`", "|" * 200]).startswith("［")

    summary = _summarize_args({"content": "x" * 500, "payload": {"nested": "y" * 200}})

    assert len(summary) <= 120
    assert "\n" not in summary
    assert "`" not in summary
    assert "|" not in summary


def test_build_max_turns_summary_sanitizes_markdown_content() -> None:
    summary = _build_max_turns_summary(
        [(1, "Write`Tool", "写入文件", "path=PLAN.yaml, content='bad' ¦ stuff")],
        3,
        "final output with ```code``` and <b>tag</b>",
    )

    assert "```" not in summary
    assert "<b>" not in summary
    assert "Write`Tool" not in summary
    assert "Write'Tool" in summary


@pytest.mark.asyncio
async def test_agent_loop_completes_after_tool_result() -> None:
    recorder = _EventRecorder()
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [_tool_call("Echo", {"text": "hello"})],
            },
            {"role": "assistant", "content": "已完成"},
        ]
    )
    caller = _ToolCaller(lambda tool_name, arguments: ToolResult(output=f"{tool_name}:{arguments['text']}"))
    entries: list[dict[str, Any]] = []

    result = await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(model="test-model"),
        system_prompt="system prompt",
        history=[{"role": "user", "content": "执行任务"}],
        tool_specs=[{"type": "function", "function": {"name": "Echo"}}],
        call_tool=caller,
        resolve_tool_name=lambda name: name,
        context=_context(recorder),
        on_entry=entries.append,
        event_handler=recorder,
    )

    assert result.output == "已完成"
    assert result.turns_used == 2
    assert result.pause_tool is None
    assert result.finish_reason == "completed"
    assert caller.calls[0][0] == "Echo"
    assert caller.calls[0][1] == {"text": "hello"}
    assert [entry["role"] for entry in entries] == ["assistant", "tool", "assistant"]
    event_types = [event.type for event in recorder.events]
    assert "tool:start" in event_types
    assert "tool:result:done" in event_types
    assert event_types.index("tool:start") < event_types.index("tool:result:done")
    tool_start_event = next(event for event in recorder.events if event.type == "tool:start")
    tool_done_event = next(event for event in recorder.events if event.type == "tool:result:done")
    assert tool_start_event.payload["arguments"] == {"text": "hello"}
    assert tool_done_event.payload["is_error"] is False
    assert tool_done_event.payload["duration_ms"] >= 0


@pytest.mark.asyncio
async def test_agent_loop_waits_for_background_follow_up_before_returning() -> None:
    recorder = _EventRecorder()
    llm = _FakeLLM(
        [
            {"role": "assistant", "content": "等待后台任务"},
            {"role": "assistant", "content": "后台任务已处理"},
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
    entries: list[dict[str, Any]] = []

    result = await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(model="test-model"),
        system_prompt="system prompt",
        history=[{"role": "user", "content": "执行任务"}],
        tool_specs=[],
        call_tool=_ToolCaller(lambda *_args: ToolResult(output="unused")),
        resolve_tool_name=lambda name: name,
        context=ToolCallContext(
            session_id="session-1",
            loop_name="root",
            cwd="/tmp/workspace",
            event_handler=recorder,
            drain_background_tasks=bg_manager.drain_completed,
        ),
        on_entry=entries.append,
        event_handler=recorder,
    )

    assert result.output == "后台任务已处理"
    assert result.turns_used == 2
    assert bg_manager.wait_calls == 1
    assert [entry["role"] for entry in entries] == ["assistant", "user", "assistant"]
    assert "以下后台任务已完成" in entries[1]["content"]
    assert len(llm.complete_calls) == 2
    assert "以下后台任务已完成" in llm.complete_calls[1][-1]["content"]


@pytest.mark.asyncio
async def test_agent_loop_emits_workspace_changed_when_tool_result_metadata_requests_it() -> None:
    recorder = _EventRecorder()
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [_tool_call("Write", {"path": "notes.txt"})],
            },
            {"role": "assistant", "content": "已完成"},
        ]
    )
    caller = _ToolCaller(
        lambda _tool_name, _arguments: ToolResult(
            output="ok",
            metadata={"workspace_changed": True},
        )
    )

    await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(model="test-model"),
        system_prompt="system prompt",
        history=[{"role": "user", "content": "写入文件"}],
        tool_specs=[{"type": "function", "function": {"name": "Write"}}],
        call_tool=caller,
        resolve_tool_name=lambda name: name,
        context=_context(recorder),
        event_handler=recorder,
    )

    event_types = [event.type for event in recorder.events]
    tool_done_index = event_types.index("tool:result:done")
    workspace_changed_index = event_types.index("workspace:changed")

    assert workspace_changed_index == tool_done_index + 1
    assert recorder.events[workspace_changed_index].payload["function"] == {"name": "Write"}
    assert recorder.events[workspace_changed_index].payload["tool_call_id"] == "tool-1"


@pytest.mark.asyncio
async def test_agent_loop_emits_llm_error_when_complete_raises() -> None:
    recorder = _EventRecorder()
    llm = _FakeLLM([RuntimeError("llm boom")])

    with pytest.raises(RuntimeError, match="llm boom"):
        await agent_loop(
            llm=llm,
            llm_config=LLMRequestConfig(model="test-model"),
            system_prompt="system prompt",
            history=[{"role": "user", "content": "执行任务"}],
            tool_specs=[],
            call_tool=_ToolCaller(lambda *_args: ToolResult(output="unused")),
            resolve_tool_name=lambda name: name,
            context=_context(recorder),
            event_handler=recorder,
        )

    llm_error_event = next(event for event in recorder.events if event.type == "llm:error")
    assert llm_error_event.payload == {"loop_name": "root", "error": "llm boom"}


@pytest.mark.asyncio
async def test_agent_loop_reports_tool_tracing_with_trace_context() -> None:
    recorder = _EventRecorder()
    tracing_provider = _RecordingTracingProvider()
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [_tool_call("Echo", {"text": "hello"})],
            },
            {"role": "assistant", "content": "done"},
        ]
    )
    caller = _ToolCaller(lambda tool_name, arguments: ToolResult(output=f"{tool_name}:{arguments['text']}"))

    await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(
            model="test-model",
            extra_headers={
                "X-Trace-Session-Id": "session-1",
                "X-Trace-Chat-Run-Id": "chat-1",
                "X-Trace-Loop-Name": "root",
            },
        ),
        system_prompt="system prompt",
        history=[{"role": "user", "content": "执行任务"}],
        tool_specs=[{"type": "function", "function": {"name": "Echo"}}],
        call_tool=caller,
        resolve_tool_name=lambda name: name,
        context=_context(recorder),
        event_handler=recorder,
        tracing_provider=tracing_provider,
    )

    assert tracing_provider.tool_starts == [
        {
            "session_id": "session-1",
            "chat_run_id": "chat-1",
            "loop_name": "root",
            "tool_name": "Echo",
            "arguments": {"text": "hello"},
        }
    ]
    assert tracing_provider.tool_ends[0]["result"] == "Echo:hello"
    assert tracing_provider.tool_ends[0]["is_error"] is False
    assert tracing_provider.tool_ends[0]["duration_ms"] >= 0


@pytest.mark.asyncio
async def test_agent_loop_reports_tool_tracing_when_tool_raises() -> None:
    recorder = _EventRecorder()
    tracing_provider = _RecordingTracingProvider()
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [_tool_call("Echo", {"text": "hello"})],
            },
            {"role": "assistant", "content": "tool failed, stopping"},
        ]
    )

    async def _failing_tool(
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: ToolCallContext,
    ) -> ToolResult:
        del tool_name, arguments, context
        raise RuntimeError("tool boom")

    result = await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(
            model="test-model",
            extra_headers={
                "X-Trace-Session-Id": "session-1",
                "X-Trace-Chat-Run-Id": "chat-1",
                "X-Trace-Loop-Name": "root",
            },
        ),
        system_prompt="system prompt",
        history=[{"role": "user", "content": "执行任务"}],
        tool_specs=[{"type": "function", "function": {"name": "Echo"}}],
        call_tool=_failing_tool,
        resolve_tool_name=lambda name: name,
        context=_context(recorder),
        event_handler=recorder,
        tracing_provider=tracing_provider,
    )

    assert tracing_provider.tool_starts[0]["tool_name"] == "Echo"
    assert "tool boom" in tracing_provider.tool_ends[0]["result"]
    assert tracing_provider.tool_ends[0]["is_error"] is True
    assert result.output == "tool failed, stopping"


@pytest.mark.asyncio
async def test_agent_loop_updates_and_finalizes_plan_progress_tracker() -> None:
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [_tool_call("Write", {"path": "notes.txt"})],
            },
            {"role": "assistant", "content": "done"},
        ]
    )
    caller = _ToolCaller(
        lambda _tool_name, _arguments: ToolResult(
            output="ok", metadata={"workspace_changed": True}
        )
    )
    tracker = _PlanTracker()

    result = await agent_loop(
        llm=llm,
        llm_config=None,
        system_prompt="system prompt",
        history=[{"role": "user", "content": "更新计划"}],
        tool_specs=[{"type": "function", "function": {"name": "Write"}}],
        call_tool=caller,
        resolve_tool_name=lambda name: f"file_ops:{name}",
        context=_context(),
        plan_progress_tracker=tracker,
    )

    assert result.output == "done"
    assert len(tracker.scheduled) == 1
    assert tracker.scheduled[0]["trigger_tool"] == "file_ops:Write"
    assert tracker.finalized is True
    assert tracker.finalize_conversation is not None


@pytest.mark.asyncio
async def test_agent_loop_injects_background_completion_reminder_before_next_turn() -> None:
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [_tool_call("BgBash", {"command": "sleep 1", "description": "run task"})],
            },
            {"role": "assistant", "content": "已收到后台完成通知"},
        ]
    )
    caller = _ToolCaller(lambda _tool_name, _arguments: ToolResult(output='{"task_id":"bg-1"}'))
    recorder = _EventRecorder()

    completed = [
        {
            "task_id": "bg-1",
            "description": "run task",
            "status": "done",
        }
    ]

    def _drain_background_tasks() -> list[dict[str, Any]]:
        nonlocal completed
        drained = completed
        completed = []
        return drained

    await agent_loop(
        llm=llm,
        llm_config=None,
        system_prompt="system prompt",
        history=[{"role": "user", "content": "后台执行"}],
        tool_specs=[{"type": "function", "function": {"name": "BgBash"}}],
        call_tool=caller,
        resolve_tool_name=lambda name: name,
        context=ToolCallContext(
            session_id="session-1",
            loop_name="root",
            cwd="/tmp/workspace",
            event_handler=recorder,
            drain_background_tasks=_drain_background_tasks,
        ),
    )

    assert any(
        message["role"] == "user" and "后台任务已完成" in str(message["content"])
        for message in llm.complete_calls[1]
    )


@pytest.mark.asyncio
async def test_agent_loop_stops_on_max_turns() -> None:
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [_tool_call("Echo", {"text": "loop"})],
            }
        ]
    )
    caller = _ToolCaller(lambda _tool_name, _arguments: ToolResult(output="ok"))

    result = await agent_loop(
        llm=llm,
        llm_config=None,
        system_prompt="system prompt",
        history=[{"role": "user", "content": "继续"}],
        tool_specs=[{"type": "function", "function": {"name": "Echo"}}],
        call_tool=caller,
        resolve_tool_name=lambda name: name,
        context=_context(),
        max_turns=1,
    )

    assert "⚠️ 因达到 1 轮执行上限，智能体被中断。" in result.output
    assert "共记录 1 次工具调用。" in result.output
    assert "1. Echo - text=loop" in result.output
    assert result.turns_used == 1
    assert result.pause_tool is None
    assert result.finish_reason == "max_turns"
    assert len(caller.calls) == 1


@pytest.mark.asyncio
async def test_agent_loop_pauses_on_configured_tool() -> None:
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [_tool_call("AskUserQuestion", {"question": "确认?"})],
            }
        ]
    )
    caller = _ToolCaller(lambda _tool_name, _arguments: ToolResult(output="已提问"))

    result = await agent_loop(
        llm=llm,
        llm_config=None,
        system_prompt="system prompt",
        history=[{"role": "user", "content": "需要确认"}],
        tool_specs=[{"type": "function", "function": {"name": "AskUserQuestion"}}],
        call_tool=caller,
        resolve_tool_name=lambda name: name,
        context=_context(),
        pause_on_tools={"AskUserQuestion"},
    )

    assert result.output == ""
    assert result.turns_used == 1
    assert result.finish_reason == "paused"
    assert result.pause_tool is not None
    assert result.pause_tool["name"] == "AskUserQuestion"
    assert result.pause_tool["arguments"] == {"question": "确认?"}


@pytest.mark.asyncio
async def test_agent_loop_propagates_cancelled_error() -> None:
    llm = _FakeLLM([asyncio.CancelledError()])
    caller = _ToolCaller(lambda _tool_name, _arguments: ToolResult(output="unused"))

    with pytest.raises(asyncio.CancelledError):
        await agent_loop(
            llm=llm,
            llm_config=None,
            system_prompt="system prompt",
            history=[{"role": "user", "content": "取消"}],
            tool_specs=[],
            call_tool=caller,
            resolve_tool_name=lambda name: name,
            context=_context(),
        )


@pytest.mark.asyncio
async def test_agent_loop_turns_tool_approval_deny_into_tool_error() -> None:
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [_tool_call("Write", {"path": "a.txt"})],
            },
            lambda messages: {
                "role": "assistant",
                "content": messages[-1]["content"],
            },
        ]
    )
    caller = _ToolCaller(lambda _tool_name, _arguments: ToolResult(output="should-not-run"))
    approval = _StaticApproval(
        ApprovalResult(
            decision=ApprovalDecision.DENY,
            reason="write denied",
        )
    )

    result = await agent_loop(
        llm=llm,
        llm_config=None,
        system_prompt="system prompt",
        history=[{"role": "user", "content": "写文件"}],
        tool_specs=[{"type": "function", "function": {"name": "Write"}}],
        call_tool=caller,
        resolve_tool_name=lambda name: name,
        context=_context(),
        tool_approval=approval,
        max_turns=2,
    )

    assert result.finish_reason == "completed"
    assert "write denied" in result.output
    assert not caller.calls
    assert len(approval.calls) == 1


@pytest.mark.asyncio
async def test_agent_loop_pauses_when_tool_approval_requires_user() -> None:
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [_tool_call("Write", {"path": "a.txt"})],
            }
        ]
    )
    caller = _ToolCaller(lambda _tool_name, _arguments: ToolResult(output="should-not-run"))
    approval = _StaticApproval(
        ApprovalResult(
            decision=ApprovalDecision.ASK_USER,
            reason="需要用户确认",
            modified_arguments={"path": "confirmed.txt"},
        )
    )

    result = await agent_loop(
        llm=llm,
        llm_config=None,
        system_prompt="system prompt",
        history=[{"role": "user", "content": "写文件"}],
        tool_specs=[{"type": "function", "function": {"name": "Write"}}],
        call_tool=caller,
        resolve_tool_name=lambda name: name,
        context=_context(),
        tool_approval=approval,
    )

    assert result.output == ""
    assert result.turns_used == 1
    assert result.finish_reason == "approval_required"
    assert result.pause_tool is not None
    assert result.pause_tool["name"] == "Write"
    assert result.pause_tool["arguments"] == {"path": "confirmed.txt"}
    assert result.pause_tool["reason"] == "需要用户确认"
    assert not caller.calls


@pytest.mark.asyncio
async def test_agent_loop_turns_argument_parse_failure_into_tool_error() -> None:
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "id": "tool-1",
                        "type": "function",
                        "function": {"name": "Write", "arguments": "{invalid json"},
                    }
                ],
            },
            lambda messages: {
                "role": "assistant",
                "content": messages[-1]["content"],
            },
        ]
    )
    caller = _ToolCaller(lambda _tool_name, _arguments: ToolResult(output="should-not-run"))

    result = await agent_loop(
        llm=llm,
        llm_config=None,
        system_prompt="system prompt",
        history=[{"role": "user", "content": "写文件"}],
        tool_specs=[{"type": "function", "function": {"name": "Write"}}],
        call_tool=caller,
        resolve_tool_name=lambda name: name,
        context=_context(),
        max_turns=2,
    )

    assert result.finish_reason == "completed"
    assert "Invalid arguments for tool 'Write'" in result.output
    assert not caller.calls
