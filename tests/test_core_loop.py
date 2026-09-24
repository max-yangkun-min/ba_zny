from __future__ import annotations

import asyncio
import json
from dataclasses import replace
from typing import Any

import pytest

from blade_agent.core.hooks import LlmRequestHookOutput, HookRunner
from blade_agent.core.runtime.loop import (
	_build_max_turns_summary,
	_parse_arguments,
	_summarize_args,
	_synthetic_interrupted_tool_batch_item,
	agent_loop,
)
from blade_agent.core.runtime.types import (
    LLMRequestConfig,
    ToolCallContext,
    ToolResult,
)
from blade_agent.host.llm import ContextLengthExceeded
from blade_agent.host.orchestrator.chat_retry import CompactionRetryLLMClient

from _core_loop_helpers import (
    _BackgroundFollowUpManager,
    _EventRecorder,
    _FakeLLM,
    _PlanTracker,
    _RecordingTracingProvider,
    _ToolCaller,
    _context,
    _tool_call,
)


class _ContextPreparer:
    def __init__(self, prepare):
        self._prepare = prepare

    async def prepare_llm_request(self, request):
        return await self._prepare(request)


class _ToolCapturingLLM(_FakeLLM):
    def __init__(self, responses: list[Any]) -> None:
        super().__init__(responses)
        self.tools_calls: list[list[dict[str, Any]] | None] = []

    async def complete(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]] | None = None,
        config: Any = None,
        on_delta: Any = None,
        on_reasoning_delta: Any = None,
        on_tool_call_created: Any = None,
    ) -> dict[str, Any]:
        self.tools_calls.append(
            None if tools is None else [dict(item) for item in tools]
        )
        return await super().complete(
            messages,
            tools=tools,
            config=config,
            on_delta=on_delta,
            on_reasoning_delta=on_reasoning_delta,
            on_tool_call_created=on_tool_call_created,
        )


class _StreamingToolCallLLM(_FakeLLM):
    async def complete(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]] | None = None,
        config: Any = None,
        on_delta: Any = None,
        on_reasoning_delta: Any = None,
        on_tool_call_created: Any = None,
    ) -> dict[str, Any]:
        del tools, config, on_delta, on_reasoning_delta
        self.complete_calls.append([dict(item) for item in messages])
        response = self._responses.pop(0)
        if on_tool_call_created and response.get("tool_calls"):
            tool_call = response["tool_calls"][0]
            on_tool_call_created(
                {
                    "index": 0,
                    "id": tool_call["id"],
                    "type": "function",
                    "function": {
                        "name": tool_call["function"]["name"],
                        "arguments": "",
                    },
                }
            )
            arguments = tool_call["function"]["arguments"]
            for delta in (arguments[:1], arguments[1:22], arguments[22:]):
                if delta:
                    on_tool_call_created(
                        {
                            "index": 0,
                            "id": tool_call["id"],
                            "type": "function",
                            "function": {"name": tool_call["function"]["name"]},
                            "arguments_delta": delta,
                        }
                    )
        return response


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


@pytest.mark.asyncio
async def test_agent_loop_sanitizes_malformed_tool_call_arguments_and_continues() -> (
    None
):
    raw_arguments = '{"text":"hello",'
    recorder = _EventRecorder()
    tool_caller = _ToolCaller(
        lambda _name, _arguments: ToolResult(output="should not run")
    )
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "id": "tool-bad-json",
                        "type": "function",
                        "function": {"name": "Echo", "arguments": raw_arguments},
                    }
                ],
            },
            {"role": "assistant", "content": "已修正"},
        ]
    )

    result = await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(model="fake"),
        system_prompt="system",
        history=[],
        call_tool=tool_caller,
        resolve_tool_name=lambda name: name,
        context=_context(recorder),
        max_turns=2,
        event_handler=recorder,
    )

    assert result.output == "已修正"
    assert len(llm.complete_calls) == 2
    assert llm.prepare_calls == []
    assert tool_caller.calls == []
    replay_messages = llm.complete_calls[1]
    assistant = next(
        message for message in replay_messages if message.get("tool_calls")
    )
    arguments = assistant["tool_calls"][0]["function"]["arguments"]
    sanitized = json.loads(arguments)
    assert sanitized["original_malformed_arguments"] == raw_arguments
    assert "JSON 格式错误" in sanitized["error"]
    tool_message = next(
        message for message in replay_messages if message.get("role") == "tool"
    )
    assert tool_message["tool_call_id"] == "tool-bad-json"
    assert "Invalid arguments for tool 'Echo'" in tool_message["content"]


def test_summarize_args_handles_empty_non_dict_and_large_values() -> None:
    assert _summarize_args({}) == ""
    assert _summarize_args(["line1\nline2", "`value`", "|" * 200]).startswith("［")

    summary = _summarize_args({"content": "x" * 500, "payload": {"nested": "y" * 200}})

    assert len(summary) <= 120
    assert "\n" not in summary
    assert "`" not in summary
    assert "|" not in summary


def test_build_max_turns_summary_cleans_markdown_content() -> None:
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
async def test_agent_loop_executes_qwen35_inline_xml_tool_call() -> None:
    class _StreamingInlineXmlLLM(_FakeLLM):
        async def complete(
            self,
            messages: list[dict[str, Any]],
            *,
            tools: list[dict[str, Any]] | None = None,
            config: Any = None,
            on_delta: Any = None,
            on_reasoning_delta: Any = None,
            on_tool_call_created: Any = None,
        ) -> dict[str, Any]:
            del messages, tools, config, on_reasoning_delta, on_tool_call_created
            response = self._responses.pop(0)
            if on_delta is not None and "<tool_call>" in response.get("content", ""):
                on_delta({"content": response["content"]})
            return response

    recorder = _EventRecorder()
    entries: list[dict[str, Any]] = []
    tool_caller = _ToolCaller(lambda _name, _arguments: ToolResult(output="written"))
    llm = _StreamingInlineXmlLLM(
        [
            {
                "role": "assistant",
                "_stream_duration_ms": 1234,
                "content": """开始
<tool_call>
<function=Write>
<parameter=description>创建文件</parameter>
<parameter=file_path>frontend/package.json</parameter>
<parameter=content>{"name":"demo"}</parameter>
</function>
</tool_call>
完成后
""",
            },
            {"role": "assistant", "content": "完成"},
        ]
    )

    result = await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(model="qwen3.5"),
        system_prompt="system",
        history=[],
        call_tool=tool_caller,
        resolve_tool_name=lambda name: name,
        context=_context(recorder),
        max_turns=2,
        event_handler=recorder,
        on_entry=entries.append,
    )

    assert result.output == "完成"
    assert len(tool_caller.calls) == 1
    tool_name, arguments, _context_arg = tool_caller.calls[0]
    assert tool_name == "Write"
    assert arguments == {
        "description": "创建文件",
        "file_path": "frontend/package.json",
        "content": '{"name":"demo"}',
    }
    response_events = [
        event for event in recorder.events if event.type == "llm:response:done"
    ]
    assert response_events[0].payload["content"] == "开始\n\n完成后"
    assert response_events[0].payload["first_token_ms"] >= 0
    assert response_events[0].payload["stream_duration_ms"] == 1234
    assert response_events[0].payload["tool_calls"][0]["function"]["name"] == "Write"
    first_assistant = next(entry for entry in entries if entry["role"] == "assistant")
    assert first_assistant["_first_token_ms"] >= 0
    assert first_assistant["_stream_duration_ms"] == 1234
    expected_blocks = [
        {"type": "text", "text": "开始\n"},
        {
            "type": "tool_call",
            "id": response_events[0].payload["tool_calls"][0]["id"],
            "name": "Write",
            "arguments": response_events[0].payload["tool_calls"][0]["function"][
                "arguments"
            ],
        },
        {"type": "text", "text": "\n完成后"},
    ]
    assert first_assistant["_blocks"] == expected_blocks
    assert response_events[0].payload["response_blocks"] == expected_blocks


@pytest.mark.asyncio
async def test_agent_loop_emits_streaming_tool_call_argument_deltas() -> None:
    recorder = _EventRecorder()
    tool_caller = _ToolCaller(lambda _name, _arguments: ToolResult(output="written"))
    tool_call = _tool_call(
        "Write",
        {"file_path": "demo.py", "content": "print(1)"},
        tool_call_id="call-1",
    )
    arguments = tool_call["function"]["arguments"]
    llm = _StreamingToolCallLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [tool_call],
                "_finish_reason": "tool_calls",
            },
            {"role": "assistant", "content": "完成"},
        ]
    )

    result = await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(model="qwen3.5"),
        system_prompt="system",
        history=[],
        call_tool=tool_caller,
        resolve_tool_name=lambda name: name,
        context=_context(recorder),
        max_turns=2,
        event_handler=recorder,
    )

    assert result.output == "完成"
    created_events = [
        event for event in recorder.events if event.type == "llm:tool_call:created"
    ]
    assert len(created_events) == 1
    assert created_events[0].payload["id"] == "call-1"
    assert created_events[0].payload["function"]["name"] == "Write"
    assert isinstance(created_events[0].payload["_provider_observed_monotonic_ns"], int)
    assert created_events[0].payload["first_token_ms"] >= 0
    delta_events = [
        event
        for event in recorder.events
        if event.type == "llm:tool_call:arguments:delta"
    ]
    assert all(event.payload["id"] == "call-1" for event in delta_events)
    assert "".join(event.payload["arguments_delta"] for event in delta_events) == arguments
    response_event = next(
        event for event in recorder.events if event.type == "llm:response:done"
    )
    assert response_event.payload["finish_reason"] == "tool_calls"


@pytest.mark.asyncio
async def test_agent_loop_runs_multiple_fork_agents_in_parallel() -> None:
    recorder = _EventRecorder()
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    _tool_call(
                        "fork:Agent",
                        {"description": "前端", "prompt": "实现前端"},
                        tool_call_id="fork-frontend",
                    ),
                    _tool_call(
                        "fork:Agent",
                        {"description": "后端", "prompt": "实现后端"},
                        tool_call_id="fork-backend",
                    ),
                ],
            },
            {"role": "assistant", "content": "完成"},
        ]
    )
    started: list[str] = []
    overlap_reached = asyncio.Event()
    active_tools = 0

    async def call_tool(
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: ToolCallContext,
    ) -> ToolResult:
        nonlocal active_tools
        del tool_name, arguments
        started.append(context.tool_call_id or "")
        active_tools += 1
        if active_tools == 2:
            overlap_reached.set()
        try:
            await asyncio.wait_for(overlap_reached.wait(), timeout=1)
            return ToolResult(output=f"{context.tool_call_id} done")
        finally:
            active_tools -= 1

    result = await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(model="fake"),
        system_prompt="system",
        history=[],
        call_tool=call_tool,
        resolve_tool_name=lambda name: name,
        context=_context(recorder),
        max_turns=3,
        event_handler=recorder,
    )

    assert result.output == "完成"
    assert started == ["fork-frontend", "fork-backend"]
    assert overlap_reached.is_set()
    start_events = [event for event in recorder.events if event.type == "tool:start"]
    assert [event.payload["tool_call_id"] for event in start_events] == [
        "fork-frontend",
        "fork-backend",
    ]
    done_events = [event for event in recorder.events if event.type == "tool:result:done"]
    assert len(done_events) == 2
    assert all(event.payload["ran_in_parallel"] is True for event in done_events)


@pytest.mark.asyncio
async def test_agent_loop_uses_on_entry_sanitized_tool_content_for_next_turn_and_event() -> (
    None
):
    recorder = _EventRecorder()
    raw_tool_output = json.dumps(
        {
            "message": "已渲染 HTML。",
            "_meta": {
                "ui": {
                    "resourceHTML": "<html><body>large ui</body></html>",
                    "target": "inline",
                    "height": 360,
                }
            },
        },
        ensure_ascii=False,
    )

    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [_tool_call("RenderHtml", {"html": "<main>demo</main>"})],
            },
            {"role": "assistant", "content": "done"},
        ]
    )

    async def call_tool(
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: ToolCallContext,
    ) -> ToolResult:
        del tool_name, arguments, context
        return ToolResult(output=raw_tool_output)

    def sanitize_tool_entry(entry: dict[str, Any]) -> None:
        if entry.get("role") != "tool" or not isinstance(entry.get("content"), str):
            return
        payload = json.loads(entry["content"])
        payload.pop("_meta", None)
        entry["content"] = json.dumps(payload, ensure_ascii=False)

    await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(model="fake"),
        system_prompt="system",
        history=[],
        call_tool=call_tool,
        resolve_tool_name=lambda name: name,
        context=_context(recorder),
        max_turns=2,
        event_handler=recorder,
        on_entry=sanitize_tool_entry,
    )

    second_turn_history = llm.complete_calls[1]
    tool_message = next(
        message for message in second_turn_history if message.get("role") == "tool"
    )
    assert json.loads(tool_message["content"]) == {"message": "已渲染 HTML。"}
    done_event = next(
        event for event in recorder.events if event.type == "tool:result:done"
    )
    assert json.loads(done_event.payload["content"]) == {"message": "已渲染 HTML。"}


@pytest.mark.asyncio
async def test_agent_loop_records_all_parallel_fork_results_before_pause() -> None:
    recorder = _EventRecorder()
    appended: list[dict[str, Any]] = []
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    _tool_call(
                        "fork:Agent",
                        {"description": "前端", "prompt": "实现前端"},
                        tool_call_id="fork-frontend",
                    ),
                    _tool_call(
                        "fork:Agent",
                        {"description": "后端", "prompt": "实现后端"},
                        tool_call_id="fork-backend",
                    ),
                ],
            },
        ]
    )

    async def call_tool(
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: ToolCallContext,
    ) -> ToolResult:
        del tool_name, arguments
        if context.tool_call_id == "fork-frontend":
            return ToolResult(
                output="frontend paused",
                pause={"kind": "askuser", "tool_call_id": context.tool_call_id},
            )
        return ToolResult(output="backend done")

    result = await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(model="fake"),
        system_prompt="system",
        history=[],
        call_tool=call_tool,
        resolve_tool_name=lambda name: name,
        context=_context(recorder),
        max_turns=3,
        event_handler=recorder,
        on_entry=appended.append,
    )

    assert result.finish_reason == "paused"
    assert result.pause_tool == {"kind": "askuser", "tool_call_id": "fork-frontend"}
    tool_messages = [entry for entry in appended if entry.get("role") == "tool"]
    assert [entry["tool_call_id"] for entry in tool_messages] == [
        "fork-frontend",
        "fork-backend",
    ]
    done_events = [
        event for event in recorder.events if event.type == "tool:result:done"
    ]
    assert [event.payload["tool_call_id"] for event in done_events] == [
        "fork-frontend",
        "fork-backend",
    ]


@pytest.mark.asyncio
async def test_agent_loop_stops_sequential_tools_after_pause() -> None:
    recorder = _EventRecorder()
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    _tool_call(
                        "AskUserQuestion", {"question": "确认吗"}, tool_call_id="ask-1"
                    ),
                    _tool_call(
                        "Write", {"content": "should not run"}, tool_call_id="write-1"
                    ),
                ],
            },
        ]
    )
    called: list[str] = []

    async def call_tool(
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: ToolCallContext,
    ) -> ToolResult:
        del arguments, context
        called.append(tool_name)
        return ToolResult(output=f"{tool_name} done")

    result = await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(model="fake"),
        system_prompt="system",
        history=[],
        call_tool=call_tool,
        resolve_tool_name=lambda name: name,
        context=_context(recorder),
        max_turns=3,
        event_handler=recorder,
        pause_on_tools={"AskUserQuestion"},
    )

    assert result.finish_reason == "paused"
    assert called == ["AskUserQuestion"]
    assert result.pause_tool == {
        "name": "AskUserQuestion",
        "arguments": {"question": "确认吗"},
        "tool_call_id": "ask-1",
    }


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
    caller = _ToolCaller(
        lambda tool_name, arguments: ToolResult(
            output=f"{tool_name}:{arguments['text']}"
        )
    )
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
    tool_start_event = next(
        event for event in recorder.events if event.type == "tool:start"
    )
    tool_done_event = next(
        event for event in recorder.events if event.type == "tool:result:done"
    )
    assert tool_start_event.payload["arguments"] == {"text": "hello"}
    assert tool_done_event.payload["is_error"] is False
    assert tool_done_event.payload["duration_ms"] >= 0


@pytest.mark.asyncio
async def test_forced_retry_replaces_core_conversation_without_rerunning_tools() -> None:
    inner = _FakeLLM(
        [
            ContextLengthExceeded("too long"),
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [_tool_call("Echo", {"text": "once"})],
            },
            {"role": "assistant", "content": "done"},
        ]
    )

    class Compactor:
        async def run(self, **_: Any) -> Any:
            return type("Result", (), {"new_branch_tip": "archive-tip"})()

    class Store:
        active_branch = "archive-tip"

    wrapper = CompactionRetryLLMClient(
        inner,
        compactor=Compactor(),
        session_id="session-1",
        history_store=Store(),
        branch_tip_ref=["old-tip"],
        event_handler=None,
        rehydrate=lambda _messages: _async_rehydrated_history(),
    )
    caller = _ToolCaller(lambda _name, arguments: ToolResult(output=arguments["text"]))

    result = await agent_loop(
        llm=wrapper,
        llm_config=LLMRequestConfig(model="test-model"),
        system_prompt="system",
        history=[{"role": "user", "content": "old branch payload"}],
        tool_specs=[{"type": "function", "function": {"name": "Echo"}}],
        call_tool=caller,
        resolve_tool_name=lambda name: name,
        context=_context(),
    )

    assert result.output == "done"
    assert len(caller.calls) == 1
    assert [message["content"] for message in inner.complete_calls[0]] == [
        "system",
        "old branch payload",
    ]
    assert all(
        "old branch payload" not in str(message.get("content"))
        for call in inner.complete_calls[1:]
        for message in call
    )
    assert inner.complete_calls[1][1]["content"] == "rebuilt from archive-tip"


def _rehydrated_history() -> list[dict[str, Any]]:
    return [
        {"role": "system", "content": "system"},
        {"role": "user", "content": "rebuilt from archive-tip"},
    ]


async def _async_rehydrated_history() -> list[dict[str, Any]]:
    return _rehydrated_history()


@pytest.mark.asyncio
async def test_agent_loop_emits_user_message_for_injected_pending_messages() -> None:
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
    caller = _ToolCaller(lambda _name, arguments: ToolResult(output=arguments["text"]))
    pending = [["看板任务已完成"]]

    def persist_entry(entry: dict[str, Any]) -> str:
        return f"entry-{entry['role']}"

    context = replace(
        _context(recorder),
        drain_pending_user_messages=lambda: pending.pop(0) if pending else [],
    )

    result = await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(model="test-model"),
        system_prompt="system prompt",
        history=[{"role": "user", "content": "执行任务"}],
        tool_specs=[{"type": "function", "function": {"name": "Echo"}}],
        call_tool=caller,
        resolve_tool_name=lambda name: name,
        context=context,
        on_entry=persist_entry,
        event_handler=recorder,
    )

    assert result.output == "已完成"
    user_events = [event for event in recorder.events if event.type == "user:message"]
    assert len(user_events) == 1
    assert user_events[0].payload["display_content"] == "看板任务已完成"
    assert user_events[0].payload["entry_id"] == "entry-user"
    # 注入的补充消息应参与下一轮 LLM 调用
    second_call = llm.complete_calls[1]
    supplement = next(
        m for m in second_call if "user-supplement" in str(m.get("content", ""))
    )
    assert "看板任务已完成" in supplement["content"]


@pytest.mark.asyncio
@pytest.mark.parametrize("async_prepare", [False, True])
async def test_agent_loop_preserves_images_in_pending_user_messages(async_prepare: bool) -> None:
    recorder = _EventRecorder()
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [_tool_call("Echo", {"text": "hello"})],
            },
            {"role": "assistant", "content": "看到了图片"},
        ]
    )
    caller = _ToolCaller(lambda _name, arguments: ToolResult(output=arguments["text"]))
    display_message = "请看这张图\n\n[附件: chart.png] 已上传到工作区路径: chart.png"
    pending = [[display_message]]
    image_part = {
        "type": "image_url",
        "image_url": {"url": "data:image/png;base64,aW1hZ2U="},
    }

    def prepare(message):
        return [{"type": "text", "text": message}, image_part]

    async def prepare_async(message):
        return prepare(message)

    context = replace(
        _context(recorder),
        drain_pending_user_messages=lambda: pending.pop(0) if pending else [],
        prepare_pending_user_message=prepare_async if async_prepare else prepare,
    )

    result = await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(model="test-model"),
        system_prompt="system prompt",
        history=[{"role": "user", "content": "执行任务"}],
        tool_specs=[{"type": "function", "function": {"name": "Echo"}}],
        call_tool=caller,
        resolve_tool_name=lambda name: name,
        context=context,
        on_entry=lambda _entry: "entry-image",
        event_handler=recorder,
    )

    assert result.output == "看到了图片"
    supplement = next(
        message
        for message in llm.complete_calls[1]
        if "user-supplement" in str(message.get("content", ""))
    )
    assert isinstance(supplement["content"], list)
    assert image_part in supplement["content"]
    user_event = next(event for event in recorder.events if event.type == "user:message")
    assert user_event.payload["display_content"] == display_message


@pytest.mark.asyncio
async def test_agent_loop_answers_pending_message_after_final_response() -> None:
    recorder = _EventRecorder()
    llm = _FakeLLM(
        [
            {"role": "assistant", "content": "第一轮已完成"},
            {"role": "assistant", "content": "收到补充，继续处理"},
        ]
    )
    drained: list[str] = []

    context = replace(
        _context(recorder),
        drain_pending_user_messages=(
            lambda: [] if drained else (drained.append("done") or ["收尾时到达的消息"])
        ),
    )

    result = await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(model="test-model"),
        system_prompt="system prompt",
        history=[{"role": "user", "content": "执行任务"}],
        call_tool=_ToolCaller(lambda _name, _arguments: ToolResult(output="")),
        resolve_tool_name=lambda name: name,
        context=context,
        on_entry=lambda entry: "entry-leftover",
        event_handler=recorder,
    )

    assert result.output == "收到补充，继续处理"
    assert len(llm.complete_calls) == 2
    user_events = [event for event in recorder.events if event.type == "user:message"]
    assert len(user_events) == 1
    assert user_events[0].payload["display_content"] == "收尾时到达的消息"
    assert user_events[0].payload["entry_id"] == "entry-leftover"
    supplement = next(
        message
        for message in llm.complete_calls[1]
        if "user-supplement" in str(message.get("content", ""))
    )
    assert "收尾时到达的消息" in supplement["content"]


@pytest.mark.asyncio
async def test_agent_loop_terminal_tool_stops_with_payload() -> None:
    recorder = _EventRecorder()
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [_tool_call("submit_result", {"answer": 42})],
            },
            {"role": "assistant", "content": "should not run"},
        ]
    )
    caller = _ToolCaller(lambda _tool_name, _arguments: ToolResult(output="submitted"))
    entries: list[dict[str, Any]] = []

    result = await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(model="test-model"),
        system_prompt="system prompt",
        history=[{"role": "user", "content": "执行任务"}],
        tool_specs=[{"type": "function", "function": {"name": "submit_result"}}],
        call_tool=caller,
        resolve_tool_name=lambda name: (
            "headless:submit_result" if name == "submit_result" else name
        ),
        context=_context(recorder),
        terminal_tools={"headless:submit_result"},
        on_entry=entries.append,
        event_handler=recorder,
    )

    assert result.finish_reason == "terminal_tool"
    assert result.terminal_payload == {"answer": 42}
    assert result.turns_used == 1
    assert len(llm.complete_calls) == 1
    assert caller.calls[0][0] == "headless:submit_result"
    assert [entry["role"] for entry in entries] == ["assistant", "tool"]


@pytest.mark.asyncio
async def test_agent_loop_terminal_tool_completes_remaining_batch_tool_responses() -> (
    None
):
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    _tool_call(
                        "submit_result", {"answer": 42}, tool_call_id="submit-1"
                    ),
                    _tool_call(
                        "Bash",
                        {"command": "echo should-not-run"},
                        tool_call_id="bash-1",
                    ),
                ],
            },
            {"role": "assistant", "content": "should not run"},
        ]
    )
    caller = _ToolCaller(lambda _tool_name, _arguments: ToolResult(output="submitted"))
    entries: list[dict[str, Any]] = []

    result = await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(model="test-model"),
        system_prompt="system prompt",
        history=[{"role": "user", "content": "执行任务"}],
        tool_specs=[
            {"type": "function", "function": {"name": "submit_result"}},
            {"type": "function", "function": {"name": "Bash"}},
        ],
        call_tool=caller,
        resolve_tool_name=lambda name: (
            "headless:submit_result" if name == "submit_result" else name
        ),
        context=_context(),
        terminal_tools={"headless:submit_result"},
        on_entry=entries.append,
    )

    assert result.finish_reason == "terminal_tool"
    assert result.terminal_payload == {"answer": 42}
    assert [call[0] for call in caller.calls] == ["headless:submit_result"]
    assert [entry["role"] for entry in entries] == ["assistant", "tool", "tool"]
    tool_entries = [entry for entry in entries if entry["role"] == "tool"]
    assert [entry["tool_call_id"] for entry in tool_entries] == ["submit-1", "bash-1"]
    assert entries[0]["tool_calls"][0]["id"] == "submit-1"
    assert entries[0]["tool_calls"][1]["id"] == "bash-1"


@pytest.mark.asyncio
async def test_agent_loop_terminal_tool_completes_remaining_cross_batch_tool_responses() -> (
    None
):
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    _tool_call(
                        "submit_result", {"answer": 42}, tool_call_id="submit-1"
                    ),
                    _tool_call(
                        "Agent", {"task": "should-not-run"}, tool_call_id="fork-1"
                    ),
                ],
            },
            {"role": "assistant", "content": "should not run"},
        ]
    )
    caller = _ToolCaller(lambda _tool_name, _arguments: ToolResult(output="submitted"))
    entries: list[dict[str, Any]] = []

    def resolve(name: str) -> str:
        if name == "submit_result":
            return "headless:submit_result"
        if name == "Agent":
            return "fork:Agent"
        return name

    result = await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(model="test-model"),
        system_prompt="system prompt",
        history=[{"role": "user", "content": "执行任务"}],
        tool_specs=[
            {"type": "function", "function": {"name": "submit_result"}},
            {"type": "function", "function": {"name": "Agent"}},
        ],
        call_tool=caller,
        resolve_tool_name=resolve,
        context=_context(),
        terminal_tools={"headless:submit_result"},
        on_entry=entries.append,
    )

    assert result.finish_reason == "terminal_tool"
    assert result.terminal_payload == {"answer": 42}
    assert [call[0] for call in caller.calls] == ["headless:submit_result"]
    tool_entries = [entry for entry in entries if entry["role"] == "tool"]
    assert [entry["tool_call_id"] for entry in tool_entries] == ["submit-1", "fork-1"]
    assert entries[0]["tool_calls"][0]["id"] == "submit-1"
    assert entries[0]["tool_calls"][1]["id"] == "fork-1"


@pytest.mark.asyncio
async def test_agent_loop_terminal_tool_stops_with_error_payload() -> None:
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [_tool_call("submit_result", {"err_msg": "无法完成"})],
            },
            {"role": "assistant", "content": "should not run"},
        ]
    )
    caller = _ToolCaller(lambda _tool_name, _arguments: ToolResult(output="submitted"))

    result = await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(model="test-model"),
        system_prompt="system prompt",
        history=[{"role": "user", "content": "执行任务"}],
        tool_specs=[{"type": "function", "function": {"name": "submit_result"}}],
        call_tool=caller,
        resolve_tool_name=lambda name: (
            "headless:submit_result" if name == "submit_result" else name
        ),
        context=_context(),
        terminal_tools={"headless:submit_result"},
    )

    assert result.finish_reason == "terminal_tool"
    assert result.terminal_payload == {"err_msg": "无法完成"}
    assert result.turns_used == 1
    assert len(llm.complete_calls) == 1


@pytest.mark.asyncio
async def test_agent_loop_terminal_tool_error_does_not_stop() -> None:
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [_tool_call("submit_result", {"answer": "bad"})],
            },
            {"role": "assistant", "content": "修正后完成"},
        ]
    )
    caller = _ToolCaller(
        lambda _tool_name, _arguments: ToolResult(output="invalid", is_error=True)
    )
    entries: list[dict[str, Any]] = []

    result = await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(model="test-model"),
        system_prompt="system prompt",
        history=[{"role": "user", "content": "执行任务"}],
        tool_specs=[{"type": "function", "function": {"name": "submit_result"}}],
        call_tool=caller,
        resolve_tool_name=lambda name: (
            "headless:submit_result" if name == "submit_result" else name
        ),
        context=_context(),
        terminal_tools={"headless:submit_result"},
        on_entry=entries.append,
    )

    assert result.finish_reason == "completed"
    assert result.terminal_payload is None
    assert result.output == "修正后完成"
    assert result.turns_used == 2
    tool_entry = next(entry for entry in entries if entry.get("role") == "tool")
    assert tool_entry["_error"] is True


def test_synthetic_interrupted_tool_message_persists_error_marker() -> None:
    item = _synthetic_interrupted_tool_batch_item(
        _tool_call("Write", {"path": "later"}, tool_call_id="skipped-1"),
        resolve_tool_name=lambda name: name,
        interrupt_message="skipped",
    )
    assert item["tool_message"]["_error"] is True


@pytest.mark.asyncio
async def test_agent_loop_on_no_tool_call_can_continue_with_follow_up() -> None:
    llm = _FakeLLM(
        [
            {"role": "assistant", "content": "我直接回答了"},
            {"role": "assistant", "content": "已按要求结束"},
        ]
    )
    entries: list[dict[str, Any]] = []
    reminders: list[str] = []

    def on_no_tool_call(last_output: str) -> str | None:
        reminders.append(last_output)
        return "请调用 submit_result 工具交付结果" if len(reminders) == 1 else None

    result = await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(model="test-model"),
        system_prompt="system prompt",
        history=[{"role": "user", "content": "执行任务"}],
        call_tool=_ToolCaller(lambda *_args: ToolResult(output="unused")),
        resolve_tool_name=lambda name: name,
        context=_context(),
        on_entry=entries.append,
        on_no_tool_call=on_no_tool_call,
    )

    assert result.output == "已按要求结束"
    assert result.turns_used == 2
    assert reminders == ["我直接回答了", "已按要求结束"]
    assert entries[1] == {
        "role": "user",
        "content": "请调用 submit_result 工具交付结果",
    }
    assert llm.complete_calls[1][-1] == entries[1]


@pytest.mark.asyncio
async def test_agent_loop_on_no_tool_call_none_keeps_normal_completion() -> None:
    llm = _FakeLLM([{"role": "assistant", "content": "自然结束"}])
    entries: list[dict[str, Any]] = []
    calls: list[str] = []

    result = await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(model="test-model"),
        system_prompt="system prompt",
        history=[{"role": "user", "content": "执行任务"}],
        call_tool=_ToolCaller(lambda *_args: ToolResult(output="unused")),
        resolve_tool_name=lambda name: name,
        context=_context(),
        on_entry=entries.append,
        on_no_tool_call=lambda last_output: calls.append(last_output) or None,
    )

    assert result.output == "自然结束"
    assert result.finish_reason == "completed"
    assert calls == ["自然结束"]
    assert [entry["role"] for entry in entries] == ["assistant"]
    assert len(llm.complete_calls) == 1


@pytest.mark.asyncio
async def test_agent_loop_refreshes_tools_between_turns_and_persists_skill_origin() -> (
    None
):
    recorder = _EventRecorder()
    llm = _ToolCapturingLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [_tool_call("LoadSkillTools", {"skill_id": "demo"})],
            },
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    _tool_call("demo_tool", {"city": "shanghai"}, tool_call_id="tool-2")
                ],
            },
            {"role": "assistant", "content": "已完成"},
        ]
    )
    tool_specs_holder = [{"type": "function", "function": {"name": "LoadSkillTools"}}]
    entries: list[dict[str, Any]] = []

    async def _caller(
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: ToolCallContext,
    ) -> ToolResult:
        del context
        if tool_name == "LoadSkillTools":
            tool_specs_holder.append(
                {"type": "function", "function": {"name": "demo_tool"}}
            )
            return ToolResult(output=json.dumps({"loaded": True}, ensure_ascii=False))
        return ToolResult(
            output=json.dumps({"ok": True}, ensure_ascii=False),
            metadata={
                "skill_origin": {
                    "skill_id": "demo",
                    "tool_name": "demo_tool",
                    "invocation_mode": "dynamic_tool",
                }
            },
        )

    result = await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(model="test-model"),
        system_prompt="system prompt",
        history=[{"role": "user", "content": "执行任务"}],
        call_tool=_caller,
        resolve_tool_name=lambda name: name,
        context=_context(recorder),
        get_tool_specs=lambda: list(tool_specs_holder),
        on_entry=entries.append,
        event_handler=recorder,
    )

    assert result.output == "已完成"
    assert [item["function"]["name"] for item in llm.tools_calls[0] or []] == [
        "LoadSkillTools"
    ]
    assert [item["function"]["name"] for item in llm.tools_calls[1] or []] == [
        "LoadSkillTools",
        "demo_tool",
    ]
    dynamic_tool_entry = next(
        entry
        for entry in entries
        if entry.get("role") == "tool" and entry.get("tool_call_id") == "tool-2"
    )
    assert dynamic_tool_entry["_skill_origin"]["tool_name"] == "demo_tool"
    tool_done_event = next(
        event
        for event in recorder.events
        if event.type == "tool:result:done"
        and event.payload["function"]["name"] == "demo_tool"
    )
    assert tool_done_event.payload["skill_origin"]["skill_id"] == "demo"


@pytest.mark.asyncio
async def test_agent_loop_applies_llm_request_hook_after_tool_result() -> None:
    recorder = _EventRecorder()
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [_tool_call("Read", {"file_path": "paper.pdf"})],
            },
            {"role": "assistant", "content": "已完成综述"},
        ]
    )
    caller = _ToolCaller(lambda *_args: ToolResult(output="PDF正文" * 2000))

    async def prepare_llm_request(request):
        if not any(item.get("role") == "tool" for item in request.messages):
            return None
        return LlmRequestHookOutput(
            messages=[
                request.messages[0],
                {"role": "user", "content": "基于十篇文章写综述"},
                {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [_tool_call("Read", {"file_path": "paper.pdf"})],
                },
                {
                    "role": "tool",
                    "tool_call_id": "tool-1",
                    "content": "[已归档工具结果]\n工具: Read\n预览: PDF正文",
                },
            ],
        )

    result = await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(model="test-model"),
        system_prompt="system prompt",
        history=[{"role": "user", "content": "基于十篇文章写综述"}],
        tool_specs=[{"type": "function", "function": {"name": "Read"}}],
        call_tool=caller,
        resolve_tool_name=lambda name: name,
        context=_context(recorder),
        event_handler=recorder,
        hook_runner=HookRunner(
            [], llm_request_hooks=[_ContextPreparer(prepare_llm_request)]
        ),
    )

    assert result.output == "已完成综述"
    assert "[已归档工具结果]" in llm.complete_calls[1][-1]["content"]
    assert "PDF正文PDF正文" not in llm.complete_calls[1][-1]["content"]


@pytest.mark.asyncio
async def test_agent_loop_passes_hook_output_to_host_without_preparing_in_core() -> None:
    recorder = _EventRecorder()
    llm = _FakeLLM([{"role": "assistant", "content": "已完成"}])

    async def prepare_llm_request(request):
        return LlmRequestHookOutput(
            messages=[
                request.messages[0],
                {"role": "user", "content": "整理后的上下文"},
            ],
        )

    result = await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(model="test-model"),
        system_prompt="system prompt",
        history=[{"role": "user", "content": "原始大上下文"}],
        tool_specs=[],
        call_tool=_ToolCaller(lambda *_args: ToolResult(output="unused")),
        resolve_tool_name=lambda name: name,
        context=_context(recorder),
        event_handler=recorder,
        hook_runner=HookRunner(
            [], llm_request_hooks=[_ContextPreparer(prepare_llm_request)]
        ),
    )

    assert result.output == "已完成"
    assert llm.prepare_calls == []
    assert llm.complete_calls[0][-1]["content"] == "整理后的上下文"


@pytest.mark.asyncio
async def test_agent_loop_carries_decision_trace_only_in_internal_request() -> None:
    recorder = _EventRecorder()
    llm = _FakeLLM([{"role": "assistant", "content": "已完成"}])

    await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(model="test-model"),
        system_prompt="system prompt",
        history=[{"role": "user", "content": "开始"}],
        tool_specs=[],
        call_tool=_ToolCaller(lambda *_args: ToolResult(output="unused")),
        resolve_tool_name=lambda name: name,
        context=_context(recorder),
        event_handler=recorder,
        decision_trace_resolver=lambda: {
            "assembly": {"system_sections": [], "contexts": []}
        },
    )

    assert llm.prepare_calls == []
    assert llm.complete_calls[0][0]["_decision_trace"] == {
        "assembly": {"system_sections": [], "contexts": []}
    }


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
            take_background_notifications=bg_manager.take,
            confirm_background_notified=bg_manager.confirm,
            wait_for_background_completion=bg_manager.wait_for_completion,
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
async def test_agent_loop_leaves_adjacent_users_for_host_request_repair() -> (
    None
):
    llm = _FakeLLM([{"role": "assistant", "content": "已处理"}])
    completed = [
        {
            "task_id": "bg-1",
            "description": "安装前端依赖",
            "status": "succeeded",
        }
    ]
    entries: list[dict[str, Any]] = []

    def _drain_background_tasks() -> list[dict[str, Any]]:
        nonlocal completed
        drained = completed
        completed = []
        return drained

    await agent_loop(
        llm=llm,
        llm_config=None,
        system_prompt="system prompt",
        history=[{"role": "user", "content": "你的源是什么？"}],
        tool_specs=[],
        call_tool=_ToolCaller(lambda *_args: ToolResult(output="unused")),
        resolve_tool_name=lambda name: name,
        context=ToolCallContext(
            session_id="session-1",
            loop_name="root",
            cwd="/tmp/workspace",
            take_background_notifications=_drain_background_tasks,
        ),
        on_entry=entries.append,
    )

    assert [entry["role"] for entry in entries] == ["user", "assistant"]
    assert entries[0]["content"].startswith("<system-reminder>")
    request_messages = llm.complete_calls[0]
    assert [message["role"] for message in request_messages] == [
        "system",
        "user",
        "user",
    ]
    assert request_messages[-2]["content"] == "你的源是什么？"
    assert request_messages[-1]["content"] == (
        "<system-reminder>\n"
        "以下后台任务已完成：\n"
        "- bg-1: 安装前端依赖 (succeeded)\n"
        "</system-reminder>"
    )


@pytest.mark.asyncio
async def test_agent_loop_emits_workspace_changed_when_tool_result_metadata_requests_it() -> (
    None
):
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
            metadata={"workspace_changed": True, "changed_paths": ["notes.txt"]},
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
    assert recorder.events[workspace_changed_index].payload["function"] == {
        "name": "Write"
    }
    assert recorder.events[workspace_changed_index].payload["tool_call_id"] == "tool-1"
    assert recorder.events[workspace_changed_index].payload["paths"] == ["notes.txt"]


@pytest.mark.asyncio
async def test_agent_loop_refreshes_system_prompt_after_workspace_change() -> None:
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [_tool_call("CD", {"path": "/root/projects/app"})],
            },
            {"role": "assistant", "content": "已切换"},
        ]
    )
    caller = _ToolCaller(
        lambda _tool_name, _arguments: ToolResult(
            output="ok",
            metadata={
                "workspace_changed": True,
                "workspace_path_changed": True,
            },
        )
    )

    workspace_change_calls = 0

    async def on_workspace_changed() -> None:
        nonlocal workspace_change_calls
        workspace_change_calls += 1

    resolver_calls = 0

    def resolve_system_prompt() -> str:
        nonlocal resolver_calls
        resolver_calls += 1
        return f"动态提示词 {resolver_calls} /root/projects/app"

    await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(model="test-model"),
        system_prompt="旧工作目录",
        system_prompt_resolver=resolve_system_prompt,
        history=[{"role": "user", "content": "切换目录"}],
        tool_specs=[{"type": "function", "function": {"name": "CD"}}],
        call_tool=caller,
        resolve_tool_name=lambda name: name,
        context=_context(_EventRecorder()),
        on_workspace_path_changed=on_workspace_changed,
    )

    assert llm.complete_calls[0][0]["content"] == "动态提示词 1 /root/projects/app"
    assert llm.complete_calls[1][0]["content"] == "动态提示词 2 /root/projects/app"
    assert resolver_calls == 2
    assert workspace_change_calls == 1


@pytest.mark.asyncio
async def test_agent_loop_moves_workspace_after_partial_shell_failure() -> None:
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [_tool_call("Bash", {"command": "blade project create; false"})],
            },
            {"role": "assistant", "content": "项目已创建，后续命令失败"},
        ]
    )
    workspace_change_calls = 0

    async def on_workspace_changed() -> None:
        nonlocal workspace_change_calls
        workspace_change_calls += 1

    await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(model="test-model"),
        system_prompt="旧工作目录",
        system_prompt_resolver=lambda: "新工作目录 /root/projects/app",
        history=[{"role": "user", "content": "创建项目"}],
        tool_specs=[{"type": "function", "function": {"name": "Bash"}}],
        call_tool=_ToolCaller(
            lambda _tool_name, _arguments: ToolResult(
                output='{"exit_code": 1}',
                is_error=True,
                metadata={
                    "workspace_changed": True,
                    "workspace_path_changed": True,
                },
            )
        ),
        resolve_tool_name=lambda name: name,
        context=_context(_EventRecorder()),
        on_workspace_path_changed=on_workspace_changed,
    )

    assert workspace_change_calls == 1
    assert llm.complete_calls[1][0]["content"] == "新工作目录 /root/projects/app"


@pytest.mark.asyncio
async def test_agent_loop_does_not_move_workspace_for_file_change() -> None:
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [_tool_call("Write", {"path": "notes.txt"})],
            },
            {"role": "assistant", "content": "已写入"},
        ]
    )
    workspace_change_calls = 0

    async def on_workspace_changed() -> None:
        nonlocal workspace_change_calls
        workspace_change_calls += 1

    await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(model="test-model"),
        system_prompt="system prompt",
        history=[{"role": "user", "content": "写入文件"}],
        tool_specs=[{"type": "function", "function": {"name": "Write"}}],
        call_tool=_ToolCaller(
            lambda _tool_name, _arguments: ToolResult(
                output="ok",
                metadata={"workspace_changed": True},
            )
        ),
        resolve_tool_name=lambda name: name,
        context=_context(_EventRecorder()),
        on_workspace_path_changed=on_workspace_changed,
    )

    assert workspace_change_calls == 0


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

    llm_error_event = next(
        event for event in recorder.events if event.type == "llm:error"
    )
    assert llm_error_event.payload == {"loop_name": "root", "error": "llm boom"}


@pytest.mark.asyncio
async def test_agent_loop_persists_streamed_text_when_llm_fails() -> None:
    class _FailingStreamingLLM(_FakeLLM):
        async def complete(
            self,
            messages: list[dict[str, Any]],
            *,
            tools: list[dict[str, Any]] | None = None,
            config: Any = None,
            on_delta: Any = None,
            on_reasoning_delta: Any = None,
            on_tool_call_created: Any = None,
        ) -> dict[str, Any]:
            del tools, config
            self.complete_calls.append([dict(item) for item in messages])
            assert on_delta is not None
            assert on_reasoning_delta is not None
            assert on_tool_call_created is not None
            on_delta({"content": "已经"})
            on_reasoning_delta("正在分析")
            on_delta({"content": "处理了一半"})
            on_tool_call_created(
                {
                    "index": 0,
                    "id": "partial-call",
                    "function": {
                        "name": "Write",
                        "arguments_delta": '{"file_path":',
                    },
                }
            )
            raise RuntimeError("upstream disconnected")

    recorder = _EventRecorder()
    entries: list[dict[str, Any]] = []
    context = replace(
        _context(recorder),
        turn_id_factory=lambda _turn: "failed-turn",
    )

    with pytest.raises(RuntimeError, match="upstream disconnected"):
        await agent_loop(
            llm=_FailingStreamingLLM([]),
            llm_config=LLMRequestConfig(model="test-model"),
            system_prompt="system prompt",
            history=[{"role": "user", "content": "继续处理"}],
            tool_specs=[],
            call_tool=_ToolCaller(lambda *_args: ToolResult(output="unused")),
            resolve_tool_name=lambda name: name,
            context=context,
            event_handler=recorder,
            on_entry=entries.append,
        )

    assert len(entries) == 1
    partial_entry = entries[0]
    assert partial_entry.pop("_first_token_ms") >= 0
    assert partial_entry.pop("_stream_duration_ms") >= 0
    assert partial_entry.pop("_duration_ms") >= 0
    assert isinstance(partial_entry.pop("_started_at"), str)
    assert partial_entry == {
        "role": "assistant",
        "content": "已经处理了一半",
        "_reasoning": "正在分析",
        "_blocks": [
            {"type": "text", "text": "已经"},
            {"type": "thinking", "thinking": "正在分析"},
            {"type": "text", "text": "处理了一半"},
            {
                "type": "tool_call",
                "id": "partial-call",
                "name": "Write",
                "arguments": "",
            },
        ],
        "tool_calls": [
            {
                "id": "partial-call",
                "type": "function",
                "function": {"name": "Write", "arguments": ""},
            }
        ],
        "_error": True,
        "_turn_id": "failed-turn",
    }
    stream_done = next(
        event for event in recorder.events if event.type == "llm:content:done"
    )
    assert stream_done.payload["first_token_ms"] >= 0
    assert stream_done.payload["stream_duration_ms"] >= 0


@pytest.mark.asyncio
async def test_agent_loop_persists_tool_first_stream_block_order() -> None:
    class _ToolFirstStreamingLLM(_FakeLLM):
        async def complete(
            self,
            messages: list[dict[str, Any]],
            *,
            tools: list[dict[str, Any]] | None = None,
            config: Any = None,
            on_delta: Any = None,
            on_reasoning_delta: Any = None,
            on_tool_call_created: Any = None,
        ) -> dict[str, Any]:
            del messages, tools, config, on_reasoning_delta
            response = self._responses.pop(0)
            if response.get("tool_calls"):
                assert on_tool_call_created is not None
                assert on_delta is not None
                on_tool_call_created(
                    {
                        "id": "ordered-call",
                        "function": {
                            "name": "Echo",
                            "arguments": '{"text":"hello"}',
                        },
                    }
                )
                on_delta({"content": "工具后的说明"})
            return response

    entries: list[dict[str, Any]] = []
    llm = _ToolFirstStreamingLLM(
        [
            {
                "role": "assistant",
                "content": "工具后的说明",
                "tool_calls": [
                    {
                        "id": "ordered-call",
                        "function": {
                            "name": "Echo",
                            "arguments": '{"text":"hello"}',
                        },
                    }
                ],
            },
            {"role": "assistant", "content": "完成"},
        ]
    )

    await agent_loop(
        llm=llm,
        llm_config=LLMRequestConfig(model="test-model"),
        system_prompt="system prompt",
        history=[{"role": "user", "content": "继续处理"}],
        tool_specs=[],
        call_tool=_ToolCaller(lambda *_args: ToolResult(output="ok")),
        resolve_tool_name=lambda name: name,
        context=_context(_EventRecorder()),
        on_entry=entries.append,
    )

    first_assistant = next(entry for entry in entries if entry["role"] == "assistant")
    assert first_assistant["_blocks"] == [
        {
            "type": "tool_call",
            "id": "ordered-call",
            "name": "Echo",
            "arguments": '{"text":"hello"}',
        },
        {"type": "text", "text": "工具后的说明"},
    ]


@pytest.mark.asyncio
async def test_agent_loop_persists_streamed_text_when_user_stops() -> None:
    """用户点停止（CancelledError）时，已经流到屏幕上的内容必须落盘。"""

    class _CancelledStreamingLLM(_FakeLLM):
        async def complete(
            self,
            messages: list[dict[str, Any]],
            *,
            tools: list[dict[str, Any]] | None = None,
            config: Any = None,
            on_delta: Any = None,
            on_reasoning_delta: Any = None,
            on_tool_call_created: Any = None,
        ) -> dict[str, Any]:
            del tools, config
            self.complete_calls.append([dict(item) for item in messages])
            assert on_delta is not None
            assert on_reasoning_delta is not None
            on_delta({"content": "已经"})
            on_reasoning_delta("正在分析")
            on_delta({"content": "处理了一半"})
            raise asyncio.CancelledError

    recorder = _EventRecorder()
    entries: list[dict[str, Any]] = []
    context = replace(
        _context(recorder),
        turn_id_factory=lambda _turn: "interrupted-turn",
    )

    with pytest.raises(asyncio.CancelledError):
        await agent_loop(
            llm=_CancelledStreamingLLM([]),
            llm_config=LLMRequestConfig(model="test-model"),
            system_prompt="system prompt",
            history=[{"role": "user", "content": "继续处理"}],
            tool_specs=[],
            call_tool=_ToolCaller(lambda *_args: ToolResult(output="unused")),
            resolve_tool_name=lambda name: name,
            context=context,
            event_handler=recorder,
            on_entry=entries.append,
        )

    assert len(entries) == 1
    partial_entry = entries[0]
    assert partial_entry.pop("_first_token_ms") >= 0
    assert partial_entry.pop("_stream_duration_ms") >= 0
    assert partial_entry.pop("_duration_ms") >= 0
    assert isinstance(partial_entry.pop("_started_at"), str)
    assert partial_entry == {
        "role": "assistant",
        "content": "已经处理了一半",
        "_reasoning": "正在分析",
        "_blocks": [
            {"type": "text", "text": "已经"},
            {"type": "thinking", "thinking": "正在分析"},
            {"type": "text", "text": "处理了一半"},
        ],
        "_interrupted": True,
        "_turn_id": "interrupted-turn",
    }
    # 主动停止不是错误，不能弹错误提示。
    assert [event for event in recorder.events if event.type == "llm:error"] == []
    stream_done = next(
        event for event in recorder.events if event.type == "llm:content:done"
    )
    assert stream_done.payload["first_token_ms"] >= 0
    assert stream_done.payload["stream_duration_ms"] >= 0


@pytest.mark.asyncio
async def test_agent_loop_discards_previous_attempt_after_stream_retry() -> None:
    class _RetryingThenFailingLLM(_FakeLLM):
        async def complete(
            self,
            messages: list[dict[str, Any]],
            *,
            tools: list[dict[str, Any]] | None = None,
            config: Any = None,
            on_delta: Any = None,
            on_reasoning_delta: Any = None,
            on_tool_call_created: Any = None,
        ) -> dict[str, Any]:
            del messages, tools, config
            assert on_delta is not None
            assert on_reasoning_delta is not None
            assert on_tool_call_created is not None
            on_delta({"content": "第一次未完成"})
            on_reasoning_delta("第一次推理")
            on_tool_call_created(
                {
                    "index": 0,
                    "id": "partial-call",
                    "function": {
                        "name": "Write",
                        "arguments_delta": '{"file_path":',
                    },
                }
            )
            on_delta({"_stream_reset": True})
            on_reasoning_delta("第二次推理")
            on_delta({"content": "第二次仍失败"})
            raise RuntimeError("upstream disconnected")

    recorder = _EventRecorder()
    entries: list[dict[str, Any]] = []

    with pytest.raises(RuntimeError, match="upstream disconnected"):
        await agent_loop(
            llm=_RetryingThenFailingLLM([]),
            llm_config=LLMRequestConfig(model="test-model"),
            system_prompt="system prompt",
            history=[{"role": "user", "content": "继续处理"}],
            tool_specs=[],
            call_tool=_ToolCaller(lambda *_args: ToolResult(output="unused")),
            resolve_tool_name=lambda name: name,
            context=_context(recorder),
            event_handler=recorder,
            on_entry=entries.append,
        )

    assert len(entries) == 1
    partial_entry = entries[0]
    assert partial_entry.pop("_first_token_ms") >= 0
    assert partial_entry.pop("_stream_duration_ms") >= 0
    assert partial_entry.pop("_duration_ms") >= 0
    assert isinstance(partial_entry.pop("_started_at"), str)
    assert partial_entry == {
        "role": "assistant",
        "content": "第二次仍失败",
        "_reasoning": "第二次推理",
        "_blocks": [
            {"type": "thinking", "thinking": "第二次推理"},
            {"type": "text", "text": "第二次仍失败"},
        ],
        "_error": True,
    }
    assert sum(event.type == "llm:stream:reset" for event in recorder.events) == 1


@pytest.mark.asyncio
async def test_agent_loop_persists_streamed_reasoning_when_llm_fails() -> None:
    class _FailingReasoningLLM(_FakeLLM):
        async def complete(
            self,
            messages: list[dict[str, Any]],
            *,
            tools: list[dict[str, Any]] | None = None,
            config: Any = None,
            on_delta: Any = None,
            on_reasoning_delta: Any = None,
            on_tool_call_created: Any = None,
        ) -> dict[str, Any]:
            del messages, tools, config, on_delta, on_tool_call_created
            assert on_reasoning_delta is not None
            on_reasoning_delta("还没来得及输出答案")
            raise RuntimeError("upstream disconnected")

    entries: list[dict[str, Any]] = []

    with pytest.raises(RuntimeError, match="upstream disconnected"):
        await agent_loop(
            llm=_FailingReasoningLLM([]),
            llm_config=LLMRequestConfig(model="test-model"),
            system_prompt="system prompt",
            history=[{"role": "user", "content": "继续处理"}],
            tool_specs=[],
            call_tool=_ToolCaller(lambda *_args: ToolResult(output="unused")),
            resolve_tool_name=lambda name: name,
            context=_context(_EventRecorder()),
            on_entry=entries.append,
        )

    assert len(entries) == 1
    partial_entry = entries[0]
    assert partial_entry.pop("_first_token_ms") >= 0
    assert partial_entry.pop("_stream_duration_ms") >= 0
    assert partial_entry.pop("_duration_ms") >= 0
    assert isinstance(partial_entry.pop("_started_at"), str)
    assert partial_entry == {
        "role": "assistant",
        "content": "",
        "_reasoning": "还没来得及输出答案",
        "_blocks": [
            {"type": "thinking", "thinking": "还没来得及输出答案"},
        ],
        "_error": True,
    }


@pytest.mark.asyncio
async def test_agent_loop_persists_tool_call_only_partial_when_llm_fails() -> None:
    class _FailingToolCallLLM(_FakeLLM):
        async def complete(
            self,
            messages: list[dict[str, Any]],
            *,
            tools: list[dict[str, Any]] | None = None,
            config: Any = None,
            on_delta: Any = None,
            on_reasoning_delta: Any = None,
            on_tool_call_created: Any = None,
        ) -> dict[str, Any]:
            del messages, tools, config, on_delta, on_reasoning_delta
            assert on_tool_call_created is not None
            on_tool_call_created(
                {
                    "id": "partial-call",
                    "function": {"name": "Write"},
                    "arguments_delta": '{"file_path":',
                }
            )
            on_tool_call_created(
                {
                    "id": "partial-call",
                    "function": {"name": "Write"},
                    "arguments_delta": '"a.txt"}',
                }
            )
            raise RuntimeError("upstream disconnected")

    recorder = _EventRecorder()
    entries: list[dict[str, Any]] = []
    context = replace(
        _context(recorder),
        turn_id_factory=lambda _turn: "tool-call-only-turn",
    )

    with pytest.raises(RuntimeError, match="upstream disconnected"):
        await agent_loop(
            llm=_FailingToolCallLLM([]),
            llm_config=LLMRequestConfig(model="test-model"),
            system_prompt="system prompt",
            history=[{"role": "user", "content": "继续处理"}],
            tool_specs=[],
            call_tool=_ToolCaller(lambda *_args: ToolResult(output="unused")),
            resolve_tool_name=lambda name: name,
            context=context,
            event_handler=recorder,
            on_entry=entries.append,
        )

    assert len(entries) == 1
    partial_entry = entries[0]
    assert partial_entry.pop("_first_token_ms") >= 0
    assert partial_entry.pop("_stream_duration_ms") >= 0
    assert partial_entry.pop("_duration_ms") >= 0
    assert isinstance(partial_entry.pop("_started_at"), str)
    assert partial_entry == {
        "role": "assistant",
        "content": "",
        "_blocks": [
            {
                "type": "tool_call",
                "id": "partial-call",
                "name": "Write",
                "arguments": '{"file_path":"a.txt"}',
            }
        ],
        "tool_calls": [
            {
                "id": "partial-call",
                "type": "function",
                "function": {
                    "name": "Write",
                    "arguments": '{"file_path":"a.txt"}',
                },
            }
        ],
        "_error": True,
        "_turn_id": "tool-call-only-turn",
    }
    stream_done = next(
        event for event in recorder.events if event.type == "llm:content:done"
    )
    assert stream_done.payload["first_token_ms"] >= 0
    assert stream_done.payload["stream_duration_ms"] >= 0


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
    caller = _ToolCaller(
        lambda tool_name, arguments: ToolResult(
            output=f"{tool_name}:{arguments['text']}"
        )
    )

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
            "tool_call_id": "tool-1",
        }
    ]
    assert tracing_provider.tool_ends[0]["tool_call_id"] == "tool-1"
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
async def test_agent_loop_injects_background_completion_reminder_before_next_turn() -> (
    None
):
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    _tool_call(
                        "BgBash", {"command": "sleep 1", "description": "run task"}
                    )
                ],
            },
            {"role": "assistant", "content": "已收到后台完成通知"},
        ]
    )
    caller = _ToolCaller(
        lambda _tool_name, _arguments: ToolResult(output='{"task_id":"bg-1"}')
    )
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
            take_background_notifications=_drain_background_tasks,
        ),
    )

    assert any(
        message["role"] == "user" and "后台任务已完成" in str(message["content"])
        for message in llm.complete_calls[1]
    )
