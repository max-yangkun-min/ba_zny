"""Pure runtime loop for the provisional core architecture."""

from __future__ import annotations

import json
import logging
import re
import time
from dataclasses import replace
from typing import Any, Callable

from ..events import EventHandler, emit
from ..hooks import HookContext, HookRunner
from ..protocols.llm import LLMClient
from ..protocols.tracing import TracingProvider
from ..protocols.tool_host import ApprovalDecision, ToolApproval
from ..tracing import extract_trace_context
from .types import AgentLoopResult, Entry, LLMRequestConfig, ToolCallContext, ToolResult

_BG_TASK_COMPLETION_WAIT_SECONDS = 5.0
_MARKDOWN_CODE_BLOCK_RE = re.compile(r"```(?:json)?\s*([\s\S]*?)```", re.IGNORECASE)

logger = logging.getLogger(__name__)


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


def _extract_json_from_markdown(text: str) -> str:
    for match in _MARKDOWN_CODE_BLOCK_RE.finditer(text):
        candidate = match.group(1).strip()
        if candidate.startswith("{") or candidate.startswith("["):
            return candidate
    return text


def _extract_json_from_wrapped_text(text: str) -> str:
    stripped = text.strip()
    if stripped.startswith("{") or stripped.startswith("["):
        return stripped

    start = min(
        (index for index in (stripped.find("{"), stripped.find("[")) if index >= 0),
        default=-1,
    )
    if start < 0:
        return stripped

    stack: list[str] = []
    in_string = False
    escape = False
    pairs = {"{": "}", "[": "]"}

    for index in range(start, len(stripped)):
        char = stripped[index]
        if in_string:
            if escape:
                escape = False
            elif char == "\\":
                escape = True
            elif char == '"':
                in_string = False
            continue

        if char == '"':
            in_string = True
            continue
        if char in pairs:
            stack.append(pairs[char])
            continue
        if char in {"}", "]"}:
            if not stack or stack.pop() != char:
                return stripped[start:]
            if not stack:
                return stripped[start : index + 1]

    return stripped[start:]


def _try_repair_truncated_json(text: str) -> str | None:
    stripped = text.rstrip()
    if not stripped or stripped[-1] in {":", ",", "{", "["}:
        return None

    stack: list[str] = []
    in_string = False
    escape = False

    for char in stripped:
        if in_string:
            if escape:
                escape = False
            elif char == "\\":
                escape = True
            elif char == '"':
                in_string = False
            continue

        if char == '"':
            in_string = True
        elif char == "{":
            stack.append("}")
        elif char == "[":
            stack.append("]")
        elif char in {"}", "]"}:
            if not stack or stack.pop() != char:
                return None

    if escape:
        return None

    suffix: list[str] = []
    if in_string:
        suffix.append('"')
    if stack:
        suffix.extend(reversed(stack))
    if not suffix:
        return None

    candidate = stripped + "".join(suffix)
    try:
        json.loads(candidate)
    except json.JSONDecodeError:
        return None
    return candidate


def _parse_arguments(raw_arguments: Any, *, tool_name: str) -> dict[str, Any] | ToolResult:
    if isinstance(raw_arguments, dict):
        return dict(raw_arguments)
    if raw_arguments is None:
        return {}
    if isinstance(raw_arguments, str):
        text = raw_arguments.strip()
        if not text:
            return {}
        text = _extract_json_from_markdown(text)
        extracted = _extract_json_from_wrapped_text(text)
        if extracted != text:
            logger.info(
                "Extracted embedded JSON payload for tool '%s' arguments",
                tool_name,
            )
            text = extracted
        try:
            parsed = json.loads(text)
        except json.JSONDecodeError as exc:
            if exc.pos >= int(len(text) * 0.8):
                logger.info(
                    "Attempting truncated JSON repair for tool '%s' arguments",
                    tool_name,
                )
                repaired = _try_repair_truncated_json(text)
                if repaired is not None:
                    logger.info(
                        "Repaired truncated JSON for tool '%s' arguments",
                        tool_name,
                    )
                    try:
                        parsed = json.loads(repaired)
                    except json.JSONDecodeError:
                        return _error_result(
                            f"Invalid arguments for tool '{tool_name}': {exc.msg}"
                        )
                else:
                    logger.warning(
                        "Failed truncated JSON repair for tool '%s' arguments",
                        tool_name,
                    )
                    return _error_result(
                        f"Invalid arguments for tool '{tool_name}': {exc.msg}"
                    )
            else:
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


def _should_trigger_plan_review(text: str) -> bool:
    """长文本（>200字符）且不以问号结尾 → 可能是任务完成总结。"""
    stripped = text.strip()
    return len(stripped) > 200 and not stripped.endswith("?") and not stripped.endswith("？")


def _extract_message_text(content: Any) -> str:
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if not isinstance(item, dict) or item.get("type") != "text":
                continue
            text = item.get("text")
            if isinstance(text, str) and text.strip():
                parts.append(text.strip())
        return "\n".join(parts).strip()
    return ""


def _sanitize_summary_text(text: str, *, max_len: int) -> str:
    sanitized = text.replace("\r\n", "\n").replace("\r", "\n")
    sanitized = re.sub(r"\s+", " ", sanitized).strip()
    sanitized = sanitized.translate(
        str.maketrans(
            {
                "`": "'",
                "|": "¦",
                "<": "＜",
                ">": "＞",
                "*": "＊",
                "_": "＿",
                "[": "［",
                "]": "］",
            }
        )
    )
    if len(sanitized) > max_len:
        return sanitized[: max_len - 3].rstrip() + "..."
    return sanitized


def _preview_summary_value(value: Any, *, max_len: int = 40, depth: int = 0) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return _sanitize_summary_text(value, max_len=max_len)
    if isinstance(value, bool | int | float):
        return str(value)
    if isinstance(value, (bytes, bytearray)):
        return f"<{type(value).__name__}:{len(value)} bytes>"
    if isinstance(value, dict):
        if not value:
            return "{}"
        if depth >= 1:
            return "{...}"
        parts: list[str] = []
        for index, (key, item) in enumerate(value.items()):
            if index >= 2:
                parts.append("...")
                break
            key_text = _sanitize_summary_text(str(key), max_len=12)
            value_text = _preview_summary_value(item, max_len=12, depth=depth + 1)
            parts.append(f"{key_text}:{value_text}")
        return _sanitize_summary_text("{" + ", ".join(parts) + "}", max_len=max_len)
    if isinstance(value, (list, tuple, set)):
        if not value:
            return "[]"
        if depth >= 1:
            return "[...]"
        parts: list[str] = []
        iterator = iter(value)
        for _ in range(2):
            try:
                item = next(iterator)
            except StopIteration:
                break
            parts.append(_preview_summary_value(item, max_len=12, depth=depth + 1))
        marker = object()
        if next(iterator, marker) is not marker:
            parts.append("...")
        return _sanitize_summary_text("[" + ", ".join(parts) + "]", max_len=max_len)
    return f"<{type(value).__name__}>"


def _summarize_args(args: Any) -> str:
    """截断工具参数生成摘要，避免序列化大文件内容。"""
    if args in (None, ""):
        return ""
    if not isinstance(args, dict):
        return _preview_summary_value(args, max_len=120)

    parts = []
    for key, value in args.items():
        key_text = _sanitize_summary_text(str(key), max_len=24)
        value_text = _preview_summary_value(value)
        parts.append(f"{key_text}={value_text}")
    result = ", ".join(parts)
    return result[:117].rstrip() + "..." if len(result) > 120 else result


def _schedule_plan_review_if_needed(
    *,
    plan_progress_tracker: Any | None,
    conversation: list[Entry],
    loop_name: str,
    last_output: str,
) -> None:
    if plan_progress_tracker is None or not _should_trigger_plan_review(last_output):
        return
    plan_progress_tracker.schedule_update(
        conversation=list(conversation),
        loop_name=loop_name,
        trigger_tool="text_output",
    )


def _build_max_turns_summary(
    tool_call_log: list[tuple[int, str, str, str]], max_turns: int, last_output: str
) -> str:
    """max_turns 超限时生成工具调用摘要。"""
    lines = [
        f"⚠️ 因达到 {max_turns} 轮执行上限，智能体被中断。",
        f"共记录 {len(tool_call_log)} 次工具调用。",
    ]
    if last_output.strip():
        preview = _sanitize_summary_text(last_output, max_len=500)
        lines.extend(["最后输出预览:", f"  {preview}"])
    lines.append("工具调用记录:")
    for idx, name, desc, args_text in tool_call_log:
        safe_name = _sanitize_summary_text(name, max_len=80)
        parts = []
        if desc:
            parts.append(_sanitize_summary_text(desc, max_len=60))
        parts.append(safe_name)
        if args_text:
            parts.append(args_text)
        lines.append(f"{idx}. {' - '.join(parts)}")
    return "\n".join(lines)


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
    pause_on_tools: set[str] | None = None,
    max_turns: int = 100,
    tool_approval: ToolApproval | None = None,
    hook_runner: HookRunner | None = None,
    event_handler: EventHandler | None = None,
    on_entry: Callable[[Entry], None] | None = None,
    plan_progress_tracker: Any | None = None,
    tracing_provider: TracingProvider | None = None,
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
        trace_headers = dict(context.trace_context or {})
        if llm_config is not None and llm_config.extra_headers:
            trace_headers.update(llm_config.extra_headers)
        trace_session_id, trace_chat_run_id, trace_loop_name = extract_trace_context(trace_headers)
        if not trace_session_id:
            trace_session_id = context.session_id
        if not trace_loop_name:
            trace_loop_name = context.loop_name

        turn_limit = max_turns
        turn_index = 0
        tool_call_log: list[tuple[int, str, str, str]] = []
        call_index = 0
        final_output = ""

        def schedule_text_output_review() -> None:
            _schedule_plan_review_if_needed(
                plan_progress_tracker=plan_progress_tracker,
                conversation=conversation,
                loop_name=context.loop_name,
                last_output=last_output,
            )

        while turn_index < turn_limit:
            turns_used = turn_index + 1
            current_turn_id = (
                context.turn_id_factory(turns_used)
                if context.turn_id_factory is not None
                else None
            )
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
                turn_id=current_turn_id,
                model=llm_config.model if llm_config is not None else None,
                context_window=llm_config.context_window if llm_config is not None else 0,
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
            try:
                raw_response = await llm.complete(
                    prepared_history,
                    tools=tool_specs or None,
                    config=llm_config,
                    on_delta=_on_delta,
                    on_reasoning_delta=_on_reasoning_delta,
                    on_tool_call_created=_on_tool_call_created,
                )
            except Exception as exc:
                emit(
                    handler,
                    "llm:error",
                    context.session_id,
                    loop_name=context.loop_name,
                    error=str(exc),
                )
                raise
            assistant_message = _normalize_message(raw_response)
            if current_turn_id is not None:
                assistant_message["_turn_id"] = current_turn_id
            emit(
                handler,
                "llm:content:done",
                context.session_id,
                loop_name=context.loop_name,
            )
            _append_entry(conversation, assistant_message, on_entry)

            content_text = _extract_message_text(assistant_message.get("content"))
            if content_text:
                last_output = content_text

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
                        schedule_text_output_review()
                        reminder = {"role": "user", "content": stop_result.reason}
                        _append_entry(conversation, reminder, on_entry)
                        turn_index += 1
                        continue
                if await _append_background_follow_up_if_needed(
                    context=context,
                    conversation=conversation,
                    on_entry=on_entry,
                ):
                    schedule_text_output_review()
                    turn_limit = max(turn_limit, turns_used + 5)
                    turn_index += 1
                    continue
                final_output = last_output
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

                call_index += 1
                raw_args = (
                    parsed_arguments
                    if not isinstance(parsed_arguments, ToolResult)
                    else function.get("arguments")
                )
                tool_desc = ""
                if isinstance(raw_args, dict):
                    tool_desc = str(
                        raw_args.get("display_name")
                        or raw_args.get("description")
                        or ""
                    ).strip()
                tool_call_log.append(
                    (call_index, resolved_tool_name or llm_tool_name, tool_desc, _summarize_args(raw_args))
                )

                tool_result: ToolResult
                pause_payload: dict[str, Any] | None = None
                tool_duration_ms = 0.0

                if resolved_tool_name is None:
                    tool_result = _error_result(f"Tool '{llm_tool_name}' is not registered")
                elif isinstance(parsed_arguments, ToolResult):
                    tool_result = parsed_arguments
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
                            final_output = last_output
                            return AgentLoopResult(
                                output=last_output,
                                turns_used=turns_used,
                                pause_tool=pause_payload,
                                finish_reason="approval_required",
                            )

                    if should_call_tool:
                        tool_started_at = time.monotonic()
                        emit(
                            handler,
                            "tool:start",
                            context.session_id,
                            loop_name=context.loop_name,
                            tool_call_id=tool_call_id,
                            tool_name=resolved_tool_name,
                            arguments=exec_arguments,
                        )
                        if tracing_provider is not None and trace_chat_run_id:
                            try:
                                tracing_provider.on_tool_start(
                                    session_id=trace_session_id,
                                    chat_run_id=trace_chat_run_id,
                                    loop_name=trace_loop_name,
                                    tool_name=resolved_tool_name,
                                    arguments=exec_arguments,
                                )
                            except Exception:
                                pass
                        try:
                            tool_result = await call_tool(
                                resolved_tool_name,
                                exec_arguments,
                                context=replace(context, tool_call_id=tool_call_id),
                            )
                        except Exception as exc:
                            tool_result = _error_result(str(exc))
                        tool_duration_ms = (time.monotonic() - tool_started_at) * 1000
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
                                    pause=tool_result.pause,
                                    extra_content=tool_result.extra_content,
                                )
                        if tracing_provider is not None and trace_chat_run_id:
                            try:
                                tracing_provider.on_tool_end(
                                    session_id=trace_session_id,
                                    chat_run_id=trace_chat_run_id,
                                    loop_name=trace_loop_name,
                                    tool_name=resolved_tool_name,
                                    result=tool_result.output,
                                    is_error=tool_result.is_error,
                                    duration_ms=tool_duration_ms,
                                )
                            except Exception:
                                pass
                if tool_result.extra_content:
                    tool_content: Any = [
                        {"type": "text", "text": tool_result.output},
                        *tool_result.extra_content,
                    ]
                else:
                    tool_content = tool_result.output
                tool_message: dict[str, Any] = {
                    "role": "tool",
                    "tool_call_id": tool_call_id,
                    "content": tool_content,
                }
                if tool_duration_ms is not None:
                    tool_message["_duration_ms"] = round(tool_duration_ms)
                _append_entry(conversation, tool_message, on_entry)
                if (
                    plan_progress_tracker is not None
                    and tool_result.metadata
                    and tool_result.metadata.get("workspace_changed") is True
                ):
                    plan_progress_tracker.schedule_update(
                        conversation=list(conversation),
                        loop_name=context.loop_name,
                        trigger_tool=resolved_tool_name or llm_tool_name,
                    )
                emit(
                    handler,
                    "tool:result:done",
                    context.session_id,
                    loop_name=context.loop_name,
                    tool_call_id=tool_call_id,
                    function={"name": resolved_tool_name or llm_tool_name},
                    content=tool_content,
                    is_error=tool_result.is_error,
                    duration_ms=tool_duration_ms,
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
                if tool_result.pause is not None and not tool_result.is_error:
                    final_output = last_output
                    return AgentLoopResult(
                        output=last_output,
                        turns_used=turns_used,
                        pause_tool=dict(tool_result.pause),
                        finish_reason="paused",
                    )

                if (
                    resolved_tool_name is not None
                    and pause_on_tools is not None
                    and resolved_tool_name in pause_on_tools
                    and not tool_result.is_error
                ):
                    final_output = last_output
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

        final_output = _build_max_turns_summary(tool_call_log, turn_limit, last_output)
        summary_turn_id = (
            context.turn_id_factory(turn_limit + 1)
            if context.turn_id_factory is not None
            else None
        )
        summary_message = {"role": "assistant", "content": final_output}
        if summary_turn_id is not None:
            summary_message["_turn_id"] = summary_turn_id
        _append_entry(conversation, summary_message, on_entry)
        # Emit events for projection pipeline: loop:turn → delta → response:done
        emit(
            handler, "loop:turn", context.session_id,
            loop_name=context.loop_name, turn=turn_limit + 1,
            turn_id=summary_turn_id,
            model=llm_config.model if llm_config is not None else None,
            context_window=llm_config.context_window if llm_config is not None else 0,
        )
        emit(handler, "llm:content:delta", context.session_id, loop_name=context.loop_name, content=final_output)
        emit(handler, "llm:content:done", context.session_id, loop_name=context.loop_name)
        emit(
            handler, "llm:response:done", context.session_id,
            loop_name=context.loop_name, role="assistant", content=final_output,
        )
        return AgentLoopResult(
            output=final_output,
            turns_used=turn_limit,
            finish_reason="max_turns",
        )
    finally:
        if plan_progress_tracker is not None and context.loop_name == "root":
            await plan_progress_tracker.finalize(
                conversation=list(conversation),
                final_output=final_output or last_output,
            )
