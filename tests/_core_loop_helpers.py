from __future__ import annotations

import asyncio
import json
import time
from collections.abc import Callable
from typing import Any

from blade_agent.core.events import Event
from blade_agent.core.hooks import HookResult, HookRunner
from blade_agent.core.protocols.tool_host import ApprovalResult
from blade_agent.core.runtime.types import ToolCallContext, ToolResult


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
        config: Any = None,
        on_delta: Callable[[Any], None] | None = None,
        on_reasoning_delta: Callable[[str], None] | None = None,
        on_tool_call_created: Callable[[Any], None] | None = None,
    ) -> dict[str, Any]:
        del tools, config, on_delta, on_reasoning_delta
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
        config: Any = None,
    ) -> list[dict[str, Any]]:
        del config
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


class _PostRewriteHookRunner(HookRunner):
    def __init__(self) -> None:
        super().__init__([])

    async def check_pre_tool_use(
        self,
        _ctx: Any,
        _tool_name: str,
        _tool_input: dict[str, Any],
    ) -> HookResult:
        return HookResult()

    async def check_post_tool_use(
        self,
        _ctx: Any,
        _tool_name: str,
        _tool_input: dict[str, Any],
        _tool_result: str,
    ) -> HookResult:
        return HookResult(tool_result="hook rewritten")

    async def check_stop(self, _ctx: Any, _last_text: str) -> HookResult:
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
    """Fake delivery side with the real two-step semantics.

    `take` peeks and `confirm` marks. Nothing is consumed by peeking, so a test
    that forgets to confirm sees the notification again — which is exactly the
    at-least-once behaviour the production registry has.
    """

    def __init__(self, completed_tasks: list[dict[str, Any]]) -> None:
        self._completed_tasks = list(completed_tasks)
        self._pending: list[dict[str, Any]] = []
        self.wait_calls = 0
        self.confirmed: list[str] = []

    def take(self) -> list[dict[str, Any]]:
        return [
            task
            for task in self._pending
            if str(task.get("task_id") or task.get("id") or "") not in self.confirmed
        ]

    def confirm(self, task_id: str) -> None:
        self.confirmed.append(task_id)

    async def wait_for_completion(self) -> bool:
        # Mirrors the registry: once nothing is left running, waiting is a
        # no-op rather than a repeated stall on every later turn.
        if not self._completed_tasks:
            return False
        self.wait_calls += 1
        self._pending = list(self._completed_tasks)
        self._completed_tasks = []
        return bool(self._pending)


async def wait_until(predicate: Callable[[], bool], timeout_s: float = 5.0) -> bool:
    """有上限的条件轮询：满足即返回，最多等 ``timeout_s``。

    调度在事件循环里异步发生，有时还牵涉线程池里的工作，所以既不能假定"再让一次
    就绪"，也不能用固定 sleep 等状态；满足条件就立刻返回，不满足也有上限。
    """
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if predicate():
            return True
        await asyncio.sleep(0.01)
    return predicate()
