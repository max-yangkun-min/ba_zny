from __future__ import annotations

import asyncio
from typing import Any

import pytest

from blade_agent.core.protocols.tool_host import ApprovalDecision, ApprovalResult
from blade_agent.core.runtime.loop import agent_loop
from blade_agent.core.runtime.types import ToolCallContext, ToolResult

from _core_loop_helpers import (
    _EventRecorder,
    _FakeLLM,
    _PostRewriteHookRunner,
    _StaticApproval,
    _ToolCaller,
    _context,
    _tool_call,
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
async def test_agent_loop_pauses_when_tool_returns_pause_payload() -> None:
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [_tool_call("Fork", {"task": "需要用户回答"}, tool_call_id="fork-1")],
            }
        ]
    )
    caller = _ToolCaller(
        lambda _tool_name, _arguments: ToolResult(
            output="child waiting",
            pause={
                "name": "AskUserQuestion",
                "arguments": {"question": "确认?"},
                "tool_call_id": "ask-1",
                "source_loop": {"name": "agent:child", "description": "子任务"},
            },
        )
    )

    result = await agent_loop(
        llm=llm,
        llm_config=None,
        system_prompt="system prompt",
        history=[{"role": "user", "content": "需要确认"}],
        tool_specs=[{"type": "function", "function": {"name": "Fork"}}],
        call_tool=caller,
        resolve_tool_name=lambda name: name,
        context=_context(),
    )

    assert result.output == ""
    assert result.turns_used == 1
    assert result.finish_reason == "paused"
    assert result.pause_tool == {
        "name": "AskUserQuestion",
        "arguments": {"question": "确认?"},
        "tool_call_id": "ask-1",
        "source_loop": {"name": "agent:child", "description": "子任务"},
    }
    assert caller.calls[0][2].tool_call_id == "fork-1"


@pytest.mark.asyncio
async def test_agent_loop_preserves_pause_when_post_tool_hook_rewrites_output() -> None:
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [_tool_call("Fork", {"task": "需要用户回答"}, tool_call_id="fork-1")],
            }
        ]
    )
    caller = _ToolCaller(
        lambda _tool_name, _arguments: ToolResult(
            output="child waiting",
            pause={
                "name": "AskUserQuestion",
                "arguments": {"question": "确认?"},
                "tool_call_id": "ask-1",
            },
        )
    )

    result = await agent_loop(
        llm=llm,
        llm_config=None,
        system_prompt="system prompt",
        history=[{"role": "user", "content": "需要确认"}],
        tool_specs=[{"type": "function", "function": {"name": "Fork"}}],
        call_tool=caller,
        resolve_tool_name=lambda name: name,
        context=_context(),
        hook_runner=_PostRewriteHookRunner(),
    )

    assert result.finish_reason == "paused"
    assert result.pause_tool == {
        "name": "AskUserQuestion",
        "arguments": {"question": "确认?"},
        "tool_call_id": "ask-1",
    }


@pytest.mark.asyncio
async def test_agent_loop_preserves_extra_content_when_post_tool_hook_rewrites_output() -> None:
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [_tool_call("Read", {"file_path": "img.png"})],
            },
            {"role": "assistant", "content": "done"},
        ]
    )
    caller = _ToolCaller(
        lambda _tool_name, _arguments: ToolResult(
            output="raw output",
            extra_content=[
                {
                    "type": "image_url",
                    "image_url": {"url": "data:image/png;base64,AAA"},
                }
            ],
        )
    )

    result = await agent_loop(
        llm=llm,
        llm_config=None,
        system_prompt="system prompt",
        history=[{"role": "user", "content": "读取图片"}],
        tool_specs=[{"type": "function", "function": {"name": "Read"}}],
        call_tool=caller,
        resolve_tool_name=lambda name: name,
        context=_context(),
        hook_runner=_PostRewriteHookRunner(),
    )

    assert result.output == "done"
    second_turn_messages = llm.complete_calls[1]
    tool_message = next(message for message in second_turn_messages if message.get("role") == "tool")
    assert tool_message["content"] == [
        {"type": "text", "text": "hook rewritten"},
        {
            "type": "image_url",
            "image_url": {"url": "data:image/png;base64,AAA"},
        },
    ]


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
async def test_agent_loop_persists_tool_reply_when_call_tool_cancelled() -> None:
    """User stop during tool execution must still emit tool-role entries so the next LLM call is valid."""

    recorded: list[dict[str, Any]] = []

    def on_entry(entry: dict[str, Any]) -> None:
        recorded.append(dict(entry))

    async def interrupting_call_tool(
        _tool_name: str,
        _arguments: dict[str, Any],
        *,
        context: ToolCallContext,
    ) -> ToolResult:
        del context
        raise asyncio.CancelledError()

    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [_tool_call("Bash", {"command": "echo hi"}, tool_call_id="Bash:1")],
            },
        ]
    )

    with pytest.raises(asyncio.CancelledError):
        await agent_loop(
            llm=llm,
            llm_config=None,
            system_prompt="system prompt",
            history=[{"role": "user", "content": "run"}],
            tool_specs=[{"type": "function", "function": {"name": "Bash"}}],
            call_tool=interrupting_call_tool,
            resolve_tool_name=lambda name: name,
            context=_context(),
            on_entry=on_entry,
            max_turns=2,
        )

    tool_msgs = [row for row in recorded if row.get("role") == "tool"]
    assert len(tool_msgs) == 1
    assert tool_msgs[0].get("tool_call_id") == "Bash:1"
    assert "中止" in str(tool_msgs[0].get("content", ""))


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
async def test_agent_loop_does_not_parallelize_fork_calls_when_approval_requires_user() -> None:
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    _tool_call("fork:Agent", {"description": "前端"}, tool_call_id="fork-frontend"),
                    _tool_call("fork:Agent", {"description": "后端"}, tool_call_id="fork-backend"),
                ],
            }
        ]
    )
    caller = _ToolCaller(lambda _tool_name, _arguments: ToolResult(output="should-not-run"))
    approval = _StaticApproval(
        ApprovalResult(
            decision=ApprovalDecision.ASK_USER,
            reason="需要用户确认",
        )
    )

    result = await agent_loop(
        llm=llm,
        llm_config=None,
        system_prompt="system prompt",
        history=[{"role": "user", "content": "写值班系统"}],
        tool_specs=[{"type": "function", "function": {"name": "fork:Agent"}}],
        call_tool=caller,
        resolve_tool_name=lambda name: name,
        context=_context(),
        tool_approval=approval,
    )

    assert result.finish_reason == "approval_required"
    assert result.pause_tool is not None
    assert result.pause_tool["tool_call_id"] == "fork-frontend"
    assert not caller.calls
    assert len(approval.calls) == 1


@pytest.mark.asyncio
async def test_agent_loop_marks_approved_fork_calls_as_sequential() -> None:
    recorder = _EventRecorder()
    entries: list[dict[str, Any]] = []
    llm = _FakeLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    _tool_call("fork:Agent", {"description": "前端"}, tool_call_id="fork-1"),
                    _tool_call("fork:Agent", {"description": "后端"}, tool_call_id="fork-2"),
                ],
            },
            {"role": "assistant", "content": "完成"},
        ]
    )
    caller = _ToolCaller(lambda _tool_name, _arguments: ToolResult(output="done"))
    approval = _StaticApproval(ApprovalResult(decision=ApprovalDecision.APPROVE))

    result = await agent_loop(
        llm=llm,
        llm_config=None,
        system_prompt="system prompt",
        history=[{"role": "user", "content": "写值班系统"}],
        tool_specs=[{"type": "function", "function": {"name": "fork:Agent"}}],
        call_tool=caller,
        resolve_tool_name=lambda name: name,
        context=_context(recorder),
        tool_approval=approval,
        event_handler=recorder,
        on_entry=entries.append,
    )

    assert result.output == "完成"
    done_events = [event for event in recorder.events if event.type == "tool:result:done"]
    assert len(done_events) == 2
    assert all(event.payload["ran_in_parallel"] is None for event in done_events)
    tool_entries = [entry for entry in entries if entry.get("role") == "tool"]
    assert len(tool_entries) == 2
    assert all("_ran_in_parallel" not in entry for entry in tool_entries)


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
