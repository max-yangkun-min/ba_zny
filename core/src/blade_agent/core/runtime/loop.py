"""Pure runtime loop for the provisional core architecture."""

from __future__ import annotations

import json
from typing import Any, Callable

from ..events import EventHandler, emit
from ..hooks import HookContext, HookRunner
from ..protocols.llm import LLMClient
from ..protocols.tool_host import ApprovalDecision, ToolApproval
from .types import AgentLoopResult, Entry, LLMRequestConfig, ToolCallContext, ToolResult

_BG_TASK_COMPLETION_WAIT_SECONDS = 5.0


def _to_payload(value: Any) -> dict[str, Any]:
    if value is None:
        return {}
    if isinstance(value, dict):
        return dict(value)
    model_dump = getattr(value, "model_dump", None)
    if callable(model_dump):
        dumped = model_dump(exclude_none=True)
        if isinstance(dumped, dict):
            return dict(dumped)
    return {"content": str(value)}


def _normalize_tool_call(tool_call: Any) -> dict[str, Any]:
    raw = _to_payload(tool_call)
    function = raw.get("function")
    if function is not None:
        raw["function"] = _to_payload(function)
    return raw


def _normalize_message(message: Any) -> dict[str, Any]:
    raw = _to_payload(message)
    raw.setdefault("role", "assistant")
    tool_calls = raw.get("tool_calls")
    if isinstance(tool_calls, list):
        raw["tool_calls"] = [_normalize_tool_call(item) for item in tool_calls]
    return raw


def _parse_arguments(raw_arguments: Any, *, tool_name: str) -> dict[str, Any] | ToolResult:
    if isinstance(raw_arguments, dict):
        return dict(raw_arguments)
    if raw_arguments is None:
        return {}
    if isinstance(raw_arguments, str):
        text = raw_arguments.strip()
        if not text:
            return {}
        try:
            parsed = json.loads(text)
        except json.JSONDecodeError as exc:
            return _error_result(
                f"Invalid arguments for tool '{tool_name}': {exc.msg}"
            )
        if isinstance(parsed, dict):
            return parsed
        return _error_result(
            f"Invalid arguments for tool '{tool_name}': expected a JSON object"
        )
    return _error_result(
        f"Invalid arguments for tool '{tool_name}': expected a JSON object"
    )


def _error_result(message: str) -> ToolResult:
    return ToolResult(
        output=json.dumps({"error": message}, ensure_ascii=False),
        is_error=True,
    )


def _append_entry(
    history: list[Entry],
    entry: Entry,
    on_entry: Callable[[Entry], None] | None,
) -> None:
    history.append(entry)
    if on_entry is not None:
        on_entry(entry)


def _append_background_completion_reminder(
    *,
    conversation: list[Entry],
    completed_tasks: list[dict[str, Any]],
    on_entry: Callable[[Entry], None] | None,
) -> None:
    if not completed_tasks:
        return

    lines = ["<system-reminder>", "以下后台任务已完成："]
    for task in completed_tasks:
        task_id = str(task.get("task_id") or task.get("id") or "").strip() or "unknown"
        status = str(task.get("status") or "").strip() or "done"
        description = str(task.get("description") or "").strip()
        summary = description or str(task.get("command") or "").strip() or task_id
        lines.append(f"- {task_id}: {summary} ({status})")
    lines.append("</system-reminder>")
    _append_entry(
        conversation,
        {"role": "user", "content": "\n".join(lines)},
        on_entry,
    )


def _get_background_follow_up_manager(
    drain_background_tasks: Callable[[], list[dict[str, Any]]] | None,
) -> Any | None:
    if drain_background_tasks is None:
        return None
    manager = getattr(drain_background_tasks, "__self__", None)
    if manager is None:
        return None
    if callable(getattr(manager, "has_running", None)) and callable(
        getattr(manager, "wait_for_completion", None)
    ):
        return manager
    return None


async def _append_background_follow_up_if_needed(
    *,
    context: ToolCallContext,
    conversation: list[Entry],
    on_entry: Callable[[Entry], None] | None,
) -> bool:
    drain_background_tasks = context.drain_background_tasks
    if drain_background_tasks is None:
        return False

    completed_tasks = drain_background_tasks()
    manager = _get_background_follow_up_manager(drain_background_tasks)
    if not completed_tasks and manager is not None and manager.has_running():
        await manager.wait_for_completion(timeout=_BG_TASK_COMPLETION_WAIT_SECONDS)
        completed_tasks = drain_background_tasks()
    if not completed_tasks:
        return False

    _append_background_completion_reminder(
        conversation=conversation,
        completed_tasks=completed_tasks,
        on_entry=on_entry,
    )
    return True


async def agent_loop(
    *,
    llm: LLMClient,
    llm_config: LLMRequestConfig | None,
    system_prompt: str,
    history: list[dict[str, Any]],
    tool_specs: list[dict[str, Any]],
    call_tool: Callable[..., Any],
    resolve_tool_name: Callable[[str], str | None],
    context: ToolCallContext,
    allowed_tools: set[str] | None = None,
    pause_on_tools: set[str] | None = None,
    max_turns: int = 30,
    tool_approval: ToolApproval | None = None,
    hook_runner: HookRunner | None = None,
    event_handler: EventHandler | None = None,
    on_entry: Callable[[Entry], None] | None = None,
    plan_progress_tracker: Any | None = None,
) -> AgentLoopResult:
    """Run the minimal LLM -> tool -> history loop with injected dependencies."""

    handler = event_handler or context.event_handler
    conversation: list[Entry] = [{"role": "system", "content": system_prompt}]
    conversation.extend(dict(message) for message in history)
    last_output = ""
    hook_ctx = (
        HookContext(
            history=conversation,
            session_id=context.session_id,
            cwd=context.cwd,
            _event_handler=handler,
        )
        if hook_runner is not None
        else None
    )

    try:
        turn_limit = max_turns
        turn_index = 0
        while turn_index < turn_limit:
            turns_used = turn_index + 1
            if context.drain_background_tasks is not None:
                _append_background_completion_reminder(
                    conversation=conversation,
                    completed_tasks=context.drain_background_tasks(),
                    on_entry=on_entry,
                )
            emit(
                handler,
                "loop:turn",
                context.session_id,
                loop_name=context.loop_name,
                turn=turns_used,
                model=llm_config.model if llm_config is not None else None,
            )

            def _on_delta(delta: Any) -> None:
                emit(
                    handler,
                    "llm:content:delta",
                    context.session_id,
                    loop_name=context.loop_name,
                    **_to_payload(delta),
                )

            def _on_reasoning_delta(text: str) -> None:
                emit(
                    handler,
                    "llm:thinking:delta",
                    context.session_id,
                    loop_name=context.loop_name,
                    content=text,
                )

            def _on_tool_call_created(tool_call: Any) -> None:
                emit(
                    handler,
                    "llm:tool_call:created",
                    context.session_id,
                    loop_name=context.loop_name,
                    **_to_payload(tool_call),
                )

            prepared_history = llm.prepare_history(conversation, config=llm_config)
            assistant_message = _normalize_message(
                await llm.complete(
                    prepared_history,
                    tools=tool_specs or None,
                    config=llm_config,
                    on_delta=_on_delta,
                    on_reasoning_delta=_on_reasoning_delta,
                    on_tool_call_created=_on_tool_call_created,
                )
            )
            emit(
                handler,
                "llm:content:done",
                context.session_id,
                loop_name=context.loop_name,
            )
            _append_entry(conversation, assistant_message, on_entry)

            content = assistant_message.get("content")
            if isinstance(content, str) and content:
                last_output = content

            response_payload = {
                key: value
                for key, value in assistant_message.items()
                if not key.startswith("_") and value is not None
            }
            if assistant_message.get("_finish_reason"):
                response_payload["finish_reason"] = assistant_message["_finish_reason"]
            if assistant_message.get("_usage") is not None:
                response_payload["usage"] = assistant_message["_usage"]
            if llm_config is not None and llm_config.model:
                response_payload["model"] = llm_config.model
            emit(
                handler,
                "llm:response:done",
                context.session_id,
                loop_name=context.loop_name,
                **response_payload,
            )

            tool_calls = assistant_message.get("tool_calls") or []
            if not tool_calls:
                if hook_runner is not None and hook_ctx is not None:
                    stop_result = await hook_runner.check_stop(hook_ctx, last_output)
                    if stop_result.decision == "deny":
                        reminder = {"role": "user", "content": stop_result.reason}
                        _append_entry(conversation, reminder, on_entry)
                        turn_index += 1
                        continue
                if await _append_background_follow_up_if_needed(
                    context=context,
                    conversation=conversation,
                    on_entry=on_entry,
                ):
                    turn_limit = max(turn_limit, turns_used + 5)
                    turn_index += 1
                    continue
                return AgentLoopResult(output=last_output, turns_used=turns_used)

            for tool_call in tool_calls:
                tool_call_id = str(tool_call.get("id", ""))
                function = tool_call.get("function", {})
                llm_tool_name = str(function.get("name", ""))
                resolved_tool_name = resolve_tool_name(llm_tool_name)
                parsed_arguments = _parse_arguments(
                    function.get("arguments"),
                    tool_name=resolved_tool_name or llm_tool_name,
                )

                tool_result: ToolResult
                pause_payload: dict[str, Any] | None = None

                if resolved_tool_name is None:
                    tool_result = _error_result(f"Tool '{llm_tool_name}' is not registered")
                elif isinstance(parsed_arguments, ToolResult):
                    tool_result = parsed_arguments
                elif allowed_tools is not None and resolved_tool_name not in allowed_tools:
                    tool_result = _error_result(
                        f"Tool '{resolved_tool_name}' is not allowed in the current mode"
                    )
                else:
                    exec_arguments = parsed_arguments
                    should_call_tool = True

                    if hook_runner is not None and hook_ctx is not None:
                        pre_result = await hook_runner.check_pre_tool_use(
                            hook_ctx,
                            resolved_tool_name,
                            exec_arguments,
                        )
                        if pre_result.decision == "deny":
                            tool_result = _error_result(
                                pre_result.reason
                                or f"Tool '{resolved_tool_name}' blocked by hook"
                            )
                            should_call_tool = False
                        else:
                            if pre_result.tool_input is not None:
                                exec_arguments = pre_result.tool_input
                    if tool_approval is not None and should_call_tool:
                        approval_result = await tool_approval.check(
                            resolved_tool_name,
                            exec_arguments,
                            context,
                        )
                        if approval_result.modified_arguments is not None:
                            exec_arguments = approval_result.modified_arguments
                        if approval_result.decision == ApprovalDecision.DENY:
                            tool_result = _error_result(
                                approval_result.reason
                                or f"Tool '{resolved_tool_name}' denied by approval"
                            )
                            should_call_tool = False
                        elif approval_result.decision == ApprovalDecision.ASK_USER:
                            pause_payload = {
                                "name": resolved_tool_name,
                                "arguments": exec_arguments,
                                "tool_call_id": tool_call_id,
                                "reason": approval_result.reason,
                            }
                            emit(
                                handler,
                                "tool:approval:required",
                                context.session_id,
                                loop_name=context.loop_name,
                                tool_call_id=tool_call_id,
                                tool_name=resolved_tool_name,
                                reason=approval_result.reason,
                            )
                            return AgentLoopResult(
                                output=last_output,
                                turns_used=turns_used,
                                pause_tool=pause_payload,
                                finish_reason="approval_required",
                            )

                    if should_call_tool:
                        tool_result = await call_tool(
                            resolved_tool_name,
                            exec_arguments,
                            context=context,
                        )
                        if hook_runner is not None and hook_ctx is not None:
                            post_result = await hook_runner.check_post_tool_use(
                                hook_ctx,
                                resolved_tool_name,
                                exec_arguments,
                                tool_result.output,
                            )
                            if post_result.decision == "deny":
                                tool_result = _error_result(
                                    post_result.reason
                                    or f"Tool '{resolved_tool_name}' rejected by hook"
                                )
                            elif post_result.tool_result is not None:
                                tool_result = ToolResult(
                                    output=post_result.tool_result,
                                    is_error=tool_result.is_error,
                                    metadata=tool_result.metadata,
                                )
                        tracker_tool_name = (resolved_tool_name or llm_tool_name).split(":", 1)[-1]
                        if (
                            plan_progress_tracker is not None
                            and plan_progress_tracker.should_trigger(tracker_tool_name)
                        ):
                            plan_progress_tracker.schedule_update(
                                tracker_tool_name,
                                exec_arguments,
                                tool_result.output,
                            )

                tool_message = {
                    "role": "tool",
                    "tool_call_id": tool_call_id,
                    "content": tool_result.output,
                }
                _append_entry(conversation, tool_message, on_entry)
                emit(
                    handler,
                    "tool:result:done",
                    context.session_id,
                    loop_name=context.loop_name,
                    tool_call_id=tool_call_id,
                    function={"name": resolved_tool_name or llm_tool_name},
                    content=tool_result.output,
                )
                if tool_result.metadata and tool_result.metadata.get("workspace_changed") is True:
                    emit(
                        handler,
                        "workspace:changed",
                        context.session_id,
                        loop_name=context.loop_name,
                        tool_call_id=tool_call_id,
                        function={"name": resolved_tool_name or llm_tool_name},
                    )

                if (
                    resolved_tool_name is not None
                    and pause_on_tools is not None
                    and resolved_tool_name in pause_on_tools
                    and not tool_result.is_error
                ):
                    return AgentLoopResult(
                        output=last_output,
                        turns_used=turns_used,
                        pause_tool={
                            "name": resolved_tool_name,
                            "arguments": exec_arguments,
                            "tool_call_id": tool_call_id,
                        },
                        finish_reason="paused",
                    )
            turn_index += 1

        return AgentLoopResult(
            output=last_output,
            turns_used=turn_limit,
            finish_reason="max_turns",
        )
    finally:
        if plan_progress_tracker is not None:
            await plan_progress_tracker.finalize()
