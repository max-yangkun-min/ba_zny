"""Pure runtime loop for the provisional core architecture."""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import re
import time
from collections.abc import Awaitable
from datetime import datetime, timezone
from typing import Any, Callable, cast

from ..events import EventHandler, emit
from ..hooks import LlmRequestHookInput, HookContext, HookRunner, copy_messages
from ..protocols.llm import LLMClient
from ..protocols.tracing import TracingProvider
from ..protocols.tool_host import ApprovalDecision, ToolApproval
from ..tracing import extract_trace_context
from .types import (
    AgentLoopResult,
    Entry,
    LLMRequestConfig,
    ToolCallContext,
    ToolResult,
    workspace_changed_paths,
)
from .response_patches import apply_response_patches

_MARKDOWN_CODE_BLOCK_RE = re.compile(r"```(?:json)?\s*([\s\S]*?)```", re.IGNORECASE)

# Shown to the model when the host cancels an in-flight tool (user stop). Keep in
# sync with host ContextBuilder repair helper for corrupted histories.
_TOOL_INTERRUPT_USER_MESSAGE = "执行已被中止（用户选择了停止）。"
_TERMINAL_TOOL_SKIP_MESSAGE = "结果已交付，已跳过后续工具调用。"

logger = logging.getLogger(__name__)


def _safe_summary_text(value: Any, max_len: int = 80) -> str:
    text = str(value).replace("\r\n", "\n").replace("\r", "\n")
    text = " ".join(text.split()).translate(str.maketrans("`|<>*[]", "'¦＜＞＊［］"))
    return text[: max_len - 3].rstrip() + "..." if len(text) > max_len else text


def _summarize_args(args: Any) -> str:
    if not args:
        return ""
    if not isinstance(args, dict):
        return _safe_summary_text(args, 120)
    parts = []
    for key, value in args.items():
        preview = (
            f"<{type(value).__name__}:{len(value)}>"
            if isinstance(value, (bytes, bytearray, list, tuple, set, dict))
            else value
        )
        parts.append(f"{_safe_summary_text(key, 24)}={_safe_summary_text(preview, 40)}")
    return _safe_summary_text(", ".join(parts), 120)


def _build_max_turns_summary(
    tool_call_log: list[tuple[int, str, str, str]], max_turns: int, last_output: str
) -> str:
    lines = [
        f"⚠️ 因达到 {max_turns} 轮执行上限，智能体被中断。",
        f"共记录 {len(tool_call_log)} 次工具调用。",
    ]
    if last_output.strip():
        lines += ["最后输出预览:", f"  {_safe_summary_text(last_output, 500)}"]
    lines.append("工具调用记录:")
    for idx, name, desc, args_text in tool_call_log:
        details = [_safe_summary_text(item, 80) for item in (desc, name, args_text) if item]
        lines.append(f"{idx}. {' - '.join(details)}")
    return "\n".join(lines)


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


def parse_tool_arguments(
    raw_arguments: Any,
    *,
    tool_name: str,
) -> dict[str, Any] | None:
    """Best-effort parse of LLM tool-call arguments, for callers outside the loop.

    Same tolerance as the agent loop (markdown fences, wrapping prose, tail
    truncation); returns None instead of a ToolResult when nothing usable is left.
    """
    parsed = _parse_arguments(raw_arguments, tool_name=tool_name)
    return parsed if isinstance(parsed, dict) else None


def _tool_argument_error_text(result: ToolResult) -> str:
    try:
        parsed = json.loads(result.output)
    except json.JSONDecodeError:
        return result.output
    if isinstance(parsed, dict) and isinstance(parsed.get("error"), str):
        return parsed["error"]
    return result.output


def _tool_call_parse_key(tool_call: dict[str, Any]) -> str:
    return str(tool_call.get("id") or id(tool_call))


def _sanitize_tool_call_arguments(
    tool_calls: list[Any],
    *,
    resolve_tool_name: Callable[[str], str | None],
) -> dict[str, dict[str, Any] | ToolResult]:
    parsed_by_id: dict[str, dict[str, Any] | ToolResult] = {}
    for tool_call in tool_calls:
        if not isinstance(tool_call, dict):
            continue
        function = tool_call.get("function")
        if not isinstance(function, dict):
            continue
        llm_tool_name = str(function.get("name", ""))
        parsed = _parse_arguments(
            function.get("arguments"),
            tool_name=resolve_tool_name(llm_tool_name) or llm_tool_name,
        )
        parsed_by_id[_tool_call_parse_key(tool_call)] = parsed
        if isinstance(parsed, ToolResult):
            raw_args = function.get("arguments")
            function["arguments"] = json.dumps(
                {
                    "error": (
                        f"你的工具调用参数 JSON 格式错误（{_tool_argument_error_text(parsed)}），"
                        "无法解析。为保证会话可用，系统已自动将原始参数保存在 "
                        "original_malformed_arguments 字段中。请检查并重新发起正确的工具调用。"
                    ),
                    "original_malformed_arguments": raw_args,
                },
                ensure_ascii=False,
            )
        else:
            function["arguments"] = json.dumps(parsed, ensure_ascii=False)
    return parsed_by_id


def _error_result(message: str) -> ToolResult:
    return ToolResult(
        output=json.dumps({"error": message}, ensure_ascii=False),
        is_error=True,
    )


def _conversation_has_tool_message(conversation: list[Any], tool_call_id: str) -> bool:
    if not tool_call_id:
        return False
    for entry in reversed(conversation):
        if not isinstance(entry, dict):
            continue
        if entry.get("role") != "tool":
            continue
        if str(entry.get("tool_call_id") or "") == tool_call_id:
            return True
    return False


def _synthetic_interrupted_tool_batch_item(
    tool_call: dict[str, Any],
    *,
    resolve_tool_name: Callable[[str], str | None],
    interrupt_message: str,
) -> dict[str, Any]:
    """Build an `_execute_tool_call` result dict for an interrupted / skipped tool."""
    tool_call_id = str(tool_call.get("id", ""))
    function = tool_call.get("function", {}) or {}
    llm_tool_name = str(function.get("name", ""))
    resolved_tool_name = resolve_tool_name(llm_tool_name)
    raw_args = function.get("arguments")
    tool_desc = ""
    tool_result = _error_result(interrupt_message)
    tool_content: Any = tool_result.output
    if tool_result.extra_content:
        tool_content = [
            {"type": "text", "text": tool_result.output},
            *tool_result.extra_content,
        ]
    tool_message: dict[str, Any] = {
        "role": "tool",
        "tool_call_id": tool_call_id,
        "name": resolved_tool_name or llm_tool_name,
        "content": tool_content,
    }
    # Keep the semantic error bit alongside the serialized tool result. The
    # live event already carries ``is_error``; persisting it here lets history
    # projection restore the same tool-call status after a page refresh.
    if tool_result.is_error:
        tool_message["_error"] = True
    # 没有真正进入执行的调用不写时长：0ms 是有效观测值，不能拿来冒充未知（#2581 I2）。
    return {
        "tool_call_id": tool_call_id,
        "llm_tool_name": llm_tool_name,
        "resolved_tool_name": resolved_tool_name,
        "raw_args": raw_args,
        "tool_desc": tool_desc,
        "tool_result": tool_result,
        "tool_content": tool_content,
        "tool_message": tool_message,
        "tool_duration_ms": None,
        "tool_started_at": None,
        "skill_origin": None,
        "exec_arguments": None,
        "pause_result": None,
    }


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


def _append_entry(
    history: list[Entry],
    entry: Entry,
    on_entry: Callable[[Entry], Any] | None,
) -> Any:
    """追加条目并返回 on_entry 的返回值（host 侧为持久化后的 entry_id）。"""
    entry_id = on_entry(entry) if on_entry is not None else None
    if isinstance(entry_id, str) and entry_id:
        entry["_entry_id"] = entry_id
    history.append(entry)
    return entry_id


def _append_background_completion_reminder(
    *,
    conversation: list[Entry],
    completed_tasks: list[dict[str, Any]],
    on_entry: Callable[[Entry], None] | None,
    confirm_notified: Callable[[str], None] | None = None,
) -> None:
    """Append the completion reminder, then confirm delivery.

    Order matters and cannot be swapped. Confirming first would drop the
    notification entirely if the append never happened; confirming afterwards
    can at worst repeat it once after a crash, and a repeat is harmless while a
    silent loss leaves the agent waiting forever.
    """
    if not completed_tasks:
        return

    lines = ["<system-reminder>", "以下后台任务已完成："]
    for task in completed_tasks:
        task_id = str(task.get("task_id") or task.get("id") or "").strip() or "unknown"
        status = str(task.get("status") or "").strip() or "done"
        reason = str(task.get("failure_reason") or "").strip()
        exit_code = task.get("exit_code")
        description = str(task.get("description") or "").strip()
        summary = description or str(task.get("command") or "").strip() or task_id
        detail = status if not reason else f"{status}: {reason}"
        if exit_code is not None:
            detail = f"{detail}, 退出码 {exit_code}"
        line = f"- {task_id}: {summary} ({detail})"
        log_path = str(task.get("log_path") or "").strip()
        if log_path:
            line = f"{line} 日志: {log_path}"
        lines.append(line)
    lines.append("</system-reminder>")
    _append_entry(
        conversation,
        {"role": "user", "content": "\n".join(lines)},
        on_entry,
    )

    if confirm_notified is None:
        return
    for task in completed_tasks:
        task_id = str(task.get("task_id") or task.get("id") or "").strip()
        if task_id:
            confirm_notified(task_id)


async def _append_background_follow_up_if_needed(
    *,
    context: ToolCallContext,
    conversation: list[Entry],
    on_entry: Callable[[Entry], None] | None,
) -> bool:
    take = context.take_background_notifications
    if take is None:
        return False

    completed_tasks = take()
    if not completed_tasks and context.wait_for_background_completion is not None:
        # A task started this turn often finishes moments later; waiting a beat
        # here avoids ending the run only to immediately start another one.
        await context.wait_for_background_completion()
        completed_tasks = take()
    if not completed_tasks:
        return False

    _append_background_completion_reminder(
        conversation=conversation,
        completed_tasks=completed_tasks,
        on_entry=on_entry,
        confirm_notified=context.confirm_background_notified,
    )
    return True


async def agent_loop(
    *,
    llm: LLMClient,
    llm_config: LLMRequestConfig | None,
    system_prompt: str,
    history: list[dict[str, Any]],
    call_tool: Callable[..., Any],
    resolve_tool_name: Callable[[str], str | None],
    context: ToolCallContext,
    tool_specs: list[dict[str, Any]] | None = None,
    get_tool_specs: Callable[[], list[dict[str, Any]]] | None = None,
    pause_on_tools: set[str] | None = None,
    terminal_tools: set[str] | None = None,
    max_turns: int = 300,
    tool_approval: ToolApproval | None = None,
    hook_runner: HookRunner | None = None,
    event_handler: EventHandler | None = None,
    on_entry: Callable[[Entry], None] | None = None,
    on_no_tool_call: Callable[[str], str | None] | None = None,
    plan_progress_tracker: Any | None = None,
    tracing_provider: TracingProvider | None = None,
    suppress_llm_error: Callable[[Exception], bool] | None = None,
    system_prompt_resolver: Callable[[], str | Awaitable[str]] | None = None,
    on_workspace_path_changed: Callable[[], None | Awaitable[None]] | None = None,
    decision_trace_resolver: Callable[
        [], dict[str, Any] | Awaitable[dict[str, Any]]
    ]
    | None = None,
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

        def _combine_runtime_supplements(messages: list[Any]) -> Any:
            parts: list[Any] = []
            for index, message in enumerate(messages):
                if index > 0:
                    parts.append({"type": "text", "text": "\n"})
                if isinstance(message, list):
                    parts.extend(message)
                else:
                    parts.append({"type": "text", "text": str(message)})
            return parts

        def _wrap_pending_message_content(content: Any) -> Any:
            if isinstance(content, str):
                return f"<user-supplement>{content}</user-supplement>"
            if isinstance(content, list):
                return [
                    {"type": "text", "text": "<user-supplement>"},
                    *content,
                    {"type": "text", "text": "</user-supplement>"},
                ]
            return f"<user-supplement>{content}</user-supplement>"

        async def _inject_pending_user_messages() -> bool:
            """Append queued user supplements and make them visible live.

            A supplement can arrive while the final assistant response is
            streaming, not only while tools are running.  Keep the append and
            projection event in one place so every path feeds the next LLM
            turn and the streaming/history projections stay in sync.
            """
            if context.drain_pending_user_messages is None:
                return False
            pending_msgs = context.drain_pending_user_messages()
            if not pending_msgs:
                return False
            display_content = "\n".join(pending_msgs)
            runtime_messages = (
                [context.prepare_pending_user_message(message) for message in pending_msgs]
                if context.prepare_pending_user_message is not None
                else pending_msgs
            )
            runtime_messages = [await message if inspect.isawaitable(message) else message
                                for message in runtime_messages]
            if all(isinstance(message, str) for message in runtime_messages):
                combined_runtime_content: Any = "\n".join(runtime_messages)
            else:
                combined_runtime_content = _combine_runtime_supplements(runtime_messages)
            runtime_content = _wrap_pending_message_content(combined_runtime_content)
            supplement: Entry = {
                "role": "user",
                "content": runtime_content,
                "_display_content": display_content,
            }
            supplement_id = _append_entry(conversation, supplement, on_entry)
            emit(
                handler,
                "user:message",
                context.session_id,
                entry_id=str(supplement_id or ""),
                display_content=supplement.get("_display_content", display_content),
            )
            return True

        while turn_index < turn_limit:
            # Request-scoped context (for example the current user's profile)
            # must be refreshed before every actual LLM turn. This only replaces
            # the in-memory system entry and never appends to history.
            if system_prompt_resolver is not None:
                refreshed_prompt = system_prompt_resolver()
                if isinstance(refreshed_prompt, Awaitable):
                    refreshed_prompt = await refreshed_prompt
                conversation[0] = {"role": "system", "content": refreshed_prompt}
            turns_used = turn_index + 1
            current_turn_id = (
                context.turn_id_factory(turns_used)
                if context.turn_id_factory is not None
                else None
            )
            streamed_content_parts: list[str] = []
            streamed_reasoning_parts: list[str] = []
            streamed_response_blocks: list[dict[str, Any]] = []
            # 逻辑模型请求的起点：一次 provider 请求（含内部重试与退避）只对应
            # 一个起点。wall clock 与 monotonic 在同一执行边界采样，时长一律
            # 由 monotonic 差值得到（#2581 I2）。
            llm_started_at: float | None = None
            llm_started_at_iso: str | None = None
            # 非 provider 操作（例如强制压缩）插入请求中间时，这段区间不计入
            # 模型请求时长。
            llm_excluded_ms: float = 0.0
            llm_gap_started_at: float | None = None
            first_token_at: float | None = None

            def _first_token_timing() -> dict[str, int]:
                nonlocal first_token_at
                if first_token_at is not None:
                    return {}
                first_token_at = time.monotonic()
                timing = {"_provider_observed_monotonic_ns": time.monotonic_ns()}
                if llm_started_at is not None:
                    timing["first_token_ms"] = round(
                        (first_token_at - llm_started_at) * 1000
                    )
                return timing

            def _excluded_ms(finished_at: float) -> float:
                if llm_gap_started_at is None:
                    return llm_excluded_ms
                return llm_excluded_ms + (finished_at - llm_gap_started_at) * 1000

            def _attach_request_timing(message: Entry, finished_at: float) -> None:
                """把总时序写回消息；没有首 token 也要有总起点与总时长。"""
                if llm_started_at is None:
                    return
                message["_started_at"] = llm_started_at_iso
                message["_duration_ms"] = max(
                    0, round((finished_at - llm_started_at) * 1000 - _excluded_ms(finished_at))
                )
                if first_token_at is None:
                    return
                message["_first_token_ms"] = round(
                    (first_token_at - llm_started_at) * 1000
                )
                message.setdefault(
                    "_stream_duration_ms", round((finished_at - first_token_at) * 1000)
                )

            def _append_response_block(
                block_type: str,
                content_key: str,
                text: str,
            ) -> None:
                if (
                    streamed_response_blocks
                    and streamed_response_blocks[-1].get("type") == block_type
                ):
                    previous = str(
                        streamed_response_blocks[-1].get(content_key) or ""
                    )
                    streamed_response_blocks[-1][content_key] = previous + text
                    return
                streamed_response_blocks.append(
                    {"type": block_type, content_key: text}
                )

            if context.take_background_notifications is not None:
                _append_background_completion_reminder(
                    conversation=conversation,
                    completed_tasks=context.take_background_notifications(),
                    on_entry=on_entry,
                    confirm_notified=context.confirm_background_notified,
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
                nonlocal first_token_at, llm_gap_started_at, llm_excluded_ms
                payload = _to_payload(delta)
                if payload.pop("_timing_gap_start", False):
                    # 请求中间插入了非 provider 操作（强制压缩）：关闭时长累计。
                    if llm_gap_started_at is None:
                        llm_gap_started_at = time.monotonic()
                    return
                if payload.pop("_timing_gap_end", False):
                    if llm_gap_started_at is not None:
                        llm_excluded_ms += (
                            time.monotonic() - llm_gap_started_at
                        ) * 1000
                        llm_gap_started_at = None
                    return
                if payload.pop("_stream_reset", False):
                    streamed_content_parts.clear()
                    streamed_reasoning_parts.clear()
                    streamed_response_blocks.clear()
                    # 只重置首 token 采样点：重试等待属于首 token 前阶段，而
                    # 请求起点不能被重试重置，否则总时长会丢掉退避时间。
                    first_token_at = None
                    emit(
                        handler,
                        "llm:stream:reset",
                        context.session_id,
                        loop_name=context.loop_name,
                    )
                    return
                payload.update(_first_token_timing())
                content = payload.get("content")
                if isinstance(content, str):
                    streamed_content_parts.append(content)
                    _append_response_block("text", "text", content)
                emit(
                    handler,
                    "llm:content:delta",
                    context.session_id,
                    loop_name=context.loop_name,
                    **payload,
                )

            def _on_reasoning_delta(text: str) -> None:
                streamed_reasoning_parts.append(text)
                _append_response_block("thinking", "thinking", text)
                emit(
                    handler,
                    "llm:thinking:delta",
                    context.session_id,
                    loop_name=context.loop_name,
                    content=text,
                    **_first_token_timing(),
                )

            def _on_tool_call_created(tool_call: Any) -> None:
                payload = _to_payload(tool_call)
                payload.update(_first_token_timing())
                tool_call_id = str(payload.get("id") or "")
                function = payload.get("function")
                function_dict = function if isinstance(function, dict) else {}
                tool_name = str(function_dict.get("name") or "")
                arguments_delta = payload.get("arguments_delta")
                existing_tool_block = next(
                    (
                        block
                        for block in streamed_response_blocks
                        if block.get("type") == "tool_call"
                        and block.get("id") == tool_call_id
                    ),
                    None,
                )
                if existing_tool_block is None and tool_call_id:
                    existing_tool_block = {
                        "type": "tool_call",
                        "id": tool_call_id,
                        "name": tool_name,
                        "arguments": "",
                    }
                    streamed_response_blocks.append(existing_tool_block)
                if existing_tool_block is not None:
                    if tool_name:
                        existing_tool_block["name"] = tool_name
                    if isinstance(arguments_delta, str):
                        existing_tool_block["arguments"] = (
                            str(existing_tool_block.get("arguments") or "")
                            + arguments_delta
                        )
                    elif isinstance(function_dict.get("arguments"), str):
                        existing_tool_block["arguments"] = function_dict["arguments"]
                emit(
                    handler,
                    (
                        "llm:tool_call:arguments:delta"
                        if "arguments_delta" in payload
                        else "llm:tool_call:created"
                    ),
                    context.session_id,
                    loop_name=context.loop_name,
                    **payload,
                )

            if hook_runner is not None and hook_ctx is not None:
                hook_ctx.history = conversation
                llm_request_hook_output = await hook_runner.run_llm_request_hooks(
                    LlmRequestHookInput(
                        messages=copy_messages(conversation),
                        turn_index=turns_used,
                        context=hook_ctx,
                    )
                )
                if llm_request_hook_output.changed:
                    conversation = copy_messages(llm_request_hook_output.messages)
                    hook_ctx.history = conversation
            request_conversation = copy_messages(conversation)
            if decision_trace_resolver is not None and request_conversation:
                decision_trace = decision_trace_resolver()
                if isinstance(decision_trace, Awaitable):
                    decision_trace = await decision_trace
                if decision_trace:
                    request_conversation[0]["_decision_trace"] = decision_trace
            current_tool_specs = (
                get_tool_specs()
                if get_tool_specs is not None
                else tool_specs or []
            )
            try:
                llm_started_at = time.monotonic()
                llm_started_at_iso = datetime.now(timezone.utc).isoformat()
                raw_response = await llm.complete(
                    request_conversation,
                    tools=current_tool_specs or None,
                    config=llm_config,
                    on_delta=_on_delta,
                    on_reasoning_delta=_on_reasoning_delta,
                    on_tool_call_created=_on_tool_call_created,
                )
                take_repaired_messages = getattr(llm, "take_repaired_messages", None)
                if callable(take_repaired_messages):
                    repaired_messages = take_repaired_messages()
                    if isinstance(repaired_messages, list):
                        conversation = copy_messages(
                            cast(list[dict[str, Any]], repaired_messages)
                        )
                        if hook_ctx is not None:
                            hook_ctx.history = conversation
            # 用户点停止走的是 CancelledError，它不是 Exception 的子类。这里必须
            # 显式列出来，否则中断时已经流到屏幕上的文本不会落盘，刷新后整轮消失。
            except (Exception, asyncio.CancelledError) as exc:
                interrupted = isinstance(exc, asyncio.CancelledError)
                suppress_error = (
                    not interrupted
                    and suppress_llm_error is not None
                    and suppress_llm_error(exc)  # type: ignore[arg-type]
                )
                if not suppress_error:
                    # 主动停止不是错误，报 llm:error 会让前端弹出错误提示。
                    if not interrupted:
                        emit(
                            handler,
                            "llm:error",
                            context.session_id,
                            loop_name=context.loop_name,
                            error=str(exc),
                        )
                    partial_content = "".join(streamed_content_parts)
                    partial_reasoning = "".join(streamed_reasoning_parts)
                    if streamed_response_blocks:
                        partial_tool_calls = [
                            {
                                "id": str(block.get("id") or ""),
                                "type": "function",
                                "function": {
                                    "name": str(block.get("name") or ""),
                                    "arguments": str(block.get("arguments") or ""),
                                },
                            }
                            for block in streamed_response_blocks
                            if block.get("type") == "tool_call"
                            and str(block.get("id") or "")
                        ]
                        partial_message: Entry = {
                            "role": "assistant",
                            "content": partial_content,
                            "_blocks": [
                                dict(block) for block in streamed_response_blocks
                            ],
                        }
                        if partial_tool_calls:
                            partial_message["tool_calls"] = partial_tool_calls
                        # 两种标记对应两种投影状态：中断显示"已中断"，异常显示"失败"。
                        if interrupted:
                            partial_message["_interrupted"] = True
                        else:
                            partial_message["_error"] = True
                        if partial_reasoning:
                            partial_message["_reasoning"] = partial_reasoning
                        if current_turn_id is not None:
                            partial_message["_turn_id"] = current_turn_id
                        llm_failed_at = time.monotonic()
                        _attach_request_timing(partial_message, llm_failed_at)
                        _append_entry(conversation, partial_message, on_entry)
                        emit(
                            handler,
                            "llm:content:done",
                            context.session_id,
                            loop_name=context.loop_name,
                            started_at=partial_message.get("_started_at"),
                            duration_ms=partial_message.get("_duration_ms"),
                            first_token_ms=partial_message.get("_first_token_ms"),
                            stream_duration_ms=partial_message.get(
                                "_stream_duration_ms"
                            ),
                        )
                raise
            assistant_message = apply_response_patches(
                _normalize_message(raw_response),
                model=llm_config.model if llm_config is not None else None,
            )
            llm_finished_at = time.monotonic()
            _attach_request_timing(assistant_message, llm_finished_at)
            if streamed_response_blocks:
                patched_content = _extract_message_text(assistant_message.get("content"))
                streamed_content = "".join(
                    str(block.get("text") or "")
                    for block in streamed_response_blocks
                    if block.get("type") == "text"
                )
                response_blocks = assistant_message.get("_blocks")
                ordered_response_blocks = (
                    [
                        dict(block)
                        for block in response_blocks
                        if isinstance(block, dict)
                        and block.get("type") in {"text", "tool_call"}
                    ]
                    if isinstance(response_blocks, list)
                    else []
                )
                if patched_content != streamed_content and ordered_response_blocks:
                    first_response_index = next(
                        (
                            index
                            for index, block in enumerate(streamed_response_blocks)
                            if block.get("type") in {"text", "tool_call"}
                        ),
                        len(streamed_response_blocks),
                    )
                    streamed_response_blocks[:] = [
                        block
                        for block in streamed_response_blocks
                        if block.get("type") not in {"text", "tool_call"}
                    ]
                    streamed_response_blocks[first_response_index:first_response_index] = (
                        ordered_response_blocks
                    )
                elif patched_content != streamed_content:
                    first_text_index = next(
                        (
                            index
                            for index, block in enumerate(streamed_response_blocks)
                            if block.get("type") == "text"
                        ),
                        len(streamed_response_blocks),
                    )
                    streamed_response_blocks[:] = [
                        block
                        for block in streamed_response_blocks
                        if block.get("type") != "text"
                    ]
                    if patched_content:
                        streamed_response_blocks.insert(
                            min(first_text_index, len(streamed_response_blocks)),
                            {"type": "text", "text": patched_content},
                        )
                if isinstance(response_blocks, list):
                    for response_block in response_blocks:
                        if not isinstance(response_block, dict):
                            continue
                        block_type = response_block.get("type")
                        if block_type not in {"text", "thinking"}:
                            continue
                        if any(
                            block.get("type") == block_type
                            for block in streamed_response_blocks
                        ):
                            continue
                        streamed_response_blocks.append(dict(response_block))
                final_tool_calls = assistant_message.get("tool_calls") or []
                for tool_call in final_tool_calls:
                    if not isinstance(tool_call, dict):
                        continue
                    tool_call_id = str(tool_call.get("id") or "")
                    function = tool_call.get("function") or {}
                    if not isinstance(function, dict):
                        continue
                    block = next(
                        (
                            item
                            for item in streamed_response_blocks
                            if item.get("type") == "tool_call"
                            and item.get("id") == tool_call_id
                        ),
                        None,
                    )
                    if block is None:
                        block = {"type": "tool_call", "id": tool_call_id}
                        streamed_response_blocks.append(block)
                    block["name"] = str(function.get("name") or "")
                    block["arguments"] = str(function.get("arguments") or "")
                # Keep structured assistant content (images, files, and other
                # provider-specific parts) alongside streamed text/tool blocks.
                # Otherwise rebuilding ``_blocks`` from string deltas silently
                # drops attachments from both live response metadata and history.
                content_parts = assistant_message.get("content")
                if isinstance(content_parts, list):
                    for part in content_parts:
                        if not isinstance(part, dict) or part.get("type") == "text":
                            continue
                        if any(
                            block.get("type") == part.get("type")
                            and block.get("content") == part
                            for block in streamed_response_blocks
                        ):
                            continue
                        streamed_response_blocks.append(
                            {"type": part.get("type", "content"), "content": dict(part)}
                        )
                assistant_message["_blocks"] = [
                    dict(block) for block in streamed_response_blocks
                ]
                # Projection consumers treat ``_blocks`` as authoritative and
                # currently only understand text/thinking/tool-call entries.
                # If the final response contains structured content (images,
                # files, etc.), leave the canonical ``content`` field intact so
                # history and live projections can render those parts instead
                # of silently discarding them as unknown blocks.
                if isinstance(content_parts, list) and any(
                    isinstance(part, dict) and part.get("type") != "text"
                    for part in content_parts
                ):
                    assistant_message.pop("_blocks", None)
            if current_turn_id is not None:
                assistant_message["_turn_id"] = current_turn_id
            tool_calls = assistant_message.get("tool_calls") or []
            parsed_tool_arguments = _sanitize_tool_call_arguments(
                tool_calls if isinstance(tool_calls, list) else [],
                resolve_tool_name=resolve_tool_name,
            )
            if isinstance(assistant_message.get("_blocks"), list):
                for call in tool_calls if isinstance(tool_calls, list) else []:
                    if not isinstance(call, dict):
                        continue
                    call_id = str(call.get("id") or "")
                    function = call.get("function")
                    if not isinstance(function, dict):
                        continue
                    for block in assistant_message["_blocks"]:
                        if isinstance(block, dict) and block.get("type") == "tool_call" and str(block.get("id") or "") == call_id:
                            original = str(block.get("arguments") or "")
                            sanitized = str(function.get("arguments") or "")
                            try:
                                changed = json.loads(original) != json.loads(sanitized)
                            except (TypeError, ValueError, json.JSONDecodeError):
                                changed = original != sanitized
                            if changed:
                                block["arguments"] = sanitized
            emit(
                handler,
                "llm:content:done",
                context.session_id,
                loop_name=context.loop_name,
                started_at=assistant_message.get("_started_at"),
                duration_ms=assistant_message.get("_duration_ms"),
                first_token_ms=assistant_message.get("_first_token_ms"),
                stream_duration_ms=assistant_message.get("_stream_duration_ms"),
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
            if "_started_at" in assistant_message:
                response_payload["started_at"] = assistant_message["_started_at"]
                response_payload["duration_ms"] = assistant_message["_duration_ms"]
            if "_first_token_ms" in assistant_message:
                response_payload["first_token_ms"] = assistant_message["_first_token_ms"]
                response_payload["stream_duration_ms"] = assistant_message[
                    "_stream_duration_ms"
                ]
            response_blocks = assistant_message.get("_blocks")
            if isinstance(response_blocks, list):
                response_payload["response_blocks"] = [
                    dict(block) for block in response_blocks if isinstance(block, dict)
                ]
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

            cancellation_requested = False
            if not tool_calls:
                # A user supplement may arrive while this final response is
                # streaming.  Do not let the loop return with only the user
                # message persisted; feed it into another model turn first.
                if await _inject_pending_user_messages():
                    schedule_text_output_review()
                    # A supplement must get at least one turn even when the
                    # previous response consumed the configured turn budget.
                    turn_limit = max(turn_limit, turns_used + 1)
                    turn_index += 1
                    continue
                if hook_runner is not None and hook_ctx is not None:
                    stop_result = await hook_runner.check_stop(hook_ctx, last_output)
                    if stop_result.decision == "deny":
                        schedule_text_output_review()
                        reminder = {"role": "user", "content": stop_result.reason}
                        _append_entry(conversation, reminder, on_entry)
                        turn_index += 1
                        continue
                if on_no_tool_call is not None:
                    follow_up = on_no_tool_call(last_output)
                    if follow_up is not None:
                        schedule_text_output_review()
                        reminder = {"role": "user", "content": follow_up}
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
                # Hooks/background delivery may yield to the event loop after
                # the first check.  Check once more immediately before
                # returning so a supplement cannot fall through to finally as
                # an unanswered user-only turn.
                if await _inject_pending_user_messages():
                    schedule_text_output_review()
                    turn_limit = max(turn_limit, turns_used + 1)
                    turn_index += 1
                    continue
                final_output = last_output
                return AgentLoopResult(output=last_output, turns_used=turns_used)

            async def _execute_tool_call(
                tool_call: dict[str, Any], *, ran_in_parallel: bool
            ) -> dict[str, Any]:
                nonlocal cancellation_requested
                tool_call_id = str(tool_call.get("id", ""))
                function = tool_call.get("function", {})
                llm_tool_name = str(function.get("name", ""))
                resolved_tool_name = resolve_tool_name(llm_tool_name)
                parsed_arguments = parsed_tool_arguments.get(_tool_call_parse_key(tool_call))
                if parsed_arguments is None:
                    parsed_arguments = _parse_arguments(
                        function.get("arguments"),
                        tool_name=resolved_tool_name or llm_tool_name,
                    )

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
                tool_result: ToolResult
                pause_result: AgentLoopResult | None = None
                # 没有真正进入执行的调用（未注册、待审批、暂停）没有耗时起点，
                # 一律为未知，不用 0 冒充（#2581 A2/I2）。
                tool_duration_ms: float | None = None
                tool_started_at_iso: str | None = None
                exec_arguments: dict[str, Any] | None = None

                if resolved_tool_name is None:
                    tool_result = _error_result(
                        f"Tool '{llm_tool_name}' is not registered. "
                        "请先调用加载工具来激活工具，然后再重试。"
                    )
                elif isinstance(parsed_arguments, ToolResult):
                    tool_result = parsed_arguments
                else:
                    exec_arguments = parsed_arguments
                    should_call_tool = True
                    execution_context = context.with_current_cwd(
                        tool_call_id=tool_call_id
                    )

                    if cancellation_requested:
                        tool_result = _error_result(_TOOL_INTERRUPT_USER_MESSAGE)
                        should_call_tool = False
                    else:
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
                                execution_context,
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
                                pause_result = AgentLoopResult(
                                    output=last_output,
                                    turns_used=turns_used,
                                    pause_tool=pause_payload,
                                    finish_reason="approval_required",
                                )
                                tool_result = ToolResult(output="")
                                should_call_tool = False

                    if should_call_tool:
                        tool_started_at = time.monotonic()
                        tool_started_at_iso = datetime.now(timezone.utc).isoformat()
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
                                    tool_call_id=tool_call_id,
                                )
                            except Exception:
                                pass
                        try:
                            tool_result = await call_tool(
                                resolved_tool_name,
                                exec_arguments,
                                context=execution_context,
                            )
                        except asyncio.CancelledError:
                            cancellation_requested = True
                            tool_result = _error_result(_TOOL_INTERRUPT_USER_MESSAGE)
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
                        if (
                            tool_result.metadata
                            and tool_result.metadata.get("workspace_path_changed") is True
                            and on_workspace_path_changed is not None
                        ):
                            changed_result = on_workspace_path_changed()
                            if isinstance(changed_result, Awaitable):
                                await changed_result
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
                                    tool_call_id=tool_call_id,
                                )
                            except Exception:
                                pass
                if pause_result is not None:
                    return {
                        "tool_call_id": tool_call_id,
                        "llm_tool_name": llm_tool_name,
                        "resolved_tool_name": resolved_tool_name,
                        "raw_args": raw_args,
                        "tool_desc": tool_desc,
                        "tool_result": tool_result,
                        "tool_duration_ms": tool_duration_ms,
                        "exec_arguments": exec_arguments,
                        "pause_result": pause_result,
                    }
                if tool_result.extra_content:
                    tool_content: Any = [
                        {"type": "text", "text": tool_result.output},
                        *tool_result.extra_content,
                    ]
                else:
                    tool_content = tool_result.output
                skill_origin = None
                if tool_result.metadata:
                    raw_skill_origin = tool_result.metadata.get("skill_origin")
                    if isinstance(raw_skill_origin, dict):
                        skill_origin = dict(raw_skill_origin)
                tool_message: dict[str, Any] = {
                    "role": "tool",
                    "tool_call_id": tool_call_id,
                    "name": resolved_tool_name or llm_tool_name,
                    "content": tool_content,
                }
                if tool_result.is_error:
                    # ``tool:result:done`` exposes this bit on the live path;
                    # retain it in JSONL so history rebuilds do not downgrade
                    # a plain-text failure to ``done``.
                    tool_message["_error"] = True
                if skill_origin is not None:
                    tool_message["_skill_origin"] = skill_origin
                if tool_duration_ms is not None:
                    tool_message["_duration_ms"] = round(tool_duration_ms)
                if tool_started_at_iso is not None:
                    # 工具起点取真正进入执行的位置，不是模型输出 tool call 的时刻。
                    tool_message["_started_at"] = tool_started_at_iso
                if ran_in_parallel:
                    tool_message["_ran_in_parallel"] = True
                return {
                    "tool_call_id": tool_call_id,
                    "llm_tool_name": llm_tool_name,
                    "resolved_tool_name": resolved_tool_name,
                    "raw_args": raw_args,
                    "tool_desc": tool_desc,
                    "tool_result": tool_result,
                    "tool_content": tool_content,
                    "tool_message": tool_message,
                    "tool_duration_ms": tool_duration_ms,
                    "tool_started_at": tool_started_at_iso,
                    "skill_origin": skill_origin,
                    "exec_arguments": exec_arguments,
                    "pause_result": None,
                    "ran_in_parallel": ran_in_parallel,
                }

            async def _run_tool_batch(
                batch: list[dict[str, Any]],
            ) -> AgentLoopResult | None:
                nonlocal call_index, final_output, cancellation_requested
                if not batch:
                    return None

                should_run_parallel = (
                    len(batch) > 1
                    and tool_approval is None
                    and all(
                        resolve_tool_name(str((tool_call.get("function") or {}).get("name", "")))
                        == "fork:Agent"
                        for tool_call in batch
                    )
                )
                def _append_skipped_tool_responses_for_terminal() -> None:
                    for skipped_tool_call in tool_calls:
                        tid = str(skipped_tool_call.get("id", ""))
                        if _conversation_has_tool_message(conversation, tid):
                            continue
                        item = _synthetic_interrupted_tool_batch_item(
                            skipped_tool_call,
                            resolve_tool_name=resolve_tool_name,
                            interrupt_message=_TERMINAL_TOOL_SKIP_MESSAGE,
                        )
                        _apply_tool_result(item)

                def _apply_tool_result(item: dict[str, Any]) -> AgentLoopResult | None:
                    nonlocal call_index, final_output
                    call_index += 1
                    tool_call_log.append(
                        (
                            call_index,
                            item["resolved_tool_name"] or item["llm_tool_name"],
                            item["tool_desc"],
                            _summarize_args(item["raw_args"]),
                        )
                    )
                    pause_result = item.get("pause_result")
                    if isinstance(pause_result, AgentLoopResult):
                        final_output = last_output
                        return pause_result

                    tool_result = item["tool_result"]
                    resolved_tool_name = item["resolved_tool_name"]
                    llm_tool_name = item["llm_tool_name"]
                    tool_call_id = item["tool_call_id"]
                    tool_content = item["tool_content"]
                    tool_duration_ms = item["tool_duration_ms"]
                    skill_origin = item["skill_origin"]
                    _append_entry(conversation, item["tool_message"], on_entry)
                    tool_content = item["tool_message"].get("content", tool_content)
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
                        started_at=item.get("tool_started_at"),
                        skill_origin=skill_origin,
                        ran_in_parallel=(
                            True if item.get("ran_in_parallel") is True else None
                        ),
                    )
                    if tool_result.metadata and tool_result.metadata.get("workspace_changed") is True:
                        workspace_change = tool_result.metadata.get("workspace_change")
                        changed_paths = workspace_changed_paths(tool_result.metadata)
                        emit(
                            handler,
                            "workspace:changed",
                            context.session_id,
                            loop_name=context.loop_name,
                            tool_call_id=tool_call_id,
                            function={"name": resolved_tool_name or llm_tool_name},
                            workspace_change=(
                                workspace_change
                                if isinstance(workspace_change, dict)
                                else None
                            ),
                            **({"paths": changed_paths} if changed_paths else {}),
                        )
                    exec_arguments = item["exec_arguments"]
                    if (
                        resolved_tool_name is not None
                        and terminal_tools is not None
                        and resolved_tool_name in terminal_tools
                        and not tool_result.is_error
                        and exec_arguments is not None
                    ):
                        final_output = last_output
                        return AgentLoopResult(
                            output=last_output,
                            turns_used=turns_used,
                            finish_reason="terminal_tool",
                            terminal_payload=exec_arguments,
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
                        and exec_arguments is not None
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
                    return None

                if should_run_parallel:
                    try:
                        batch_results = await asyncio.gather(
                            *(
                                _execute_tool_call(tool_call, ran_in_parallel=True)
                                for tool_call in batch
                            )
                        )
                    except asyncio.CancelledError:
                        cancellation_requested = True
                        for tool_call in batch:
                            tid = str(tool_call.get("id", ""))
                            if _conversation_has_tool_message(conversation, tid):
                                continue
                            item = _synthetic_interrupted_tool_batch_item(
                                tool_call,
                                resolve_tool_name=resolve_tool_name,
                                interrupt_message=_TOOL_INTERRUPT_USER_MESSAGE,
                            )
                            maybe_result = _apply_tool_result(item)
                            if maybe_result is not None:
                                raise asyncio.CancelledError from None
                        raise
                    pending_pause_result: AgentLoopResult | None = None
                    for item in batch_results:
                        maybe_result = _apply_tool_result(item)
                        if pending_pause_result is None:
                            pending_pause_result = maybe_result
                    if pending_pause_result is not None:
                        return pending_pause_result
                else:
                    for tool_call in batch:
                        maybe_result = _apply_tool_result(
                            await _execute_tool_call(
                                tool_call, ran_in_parallel=False
                            )
                        )
                        if maybe_result is not None:
                            if maybe_result.finish_reason == "terminal_tool":
                                _append_skipped_tool_responses_for_terminal()
                            return maybe_result
                if cancellation_requested:
                    raise asyncio.CancelledError
                return None

            current_batch: list[dict[str, Any]] = []
            current_parallel_key: str | None = None
            for tool_call in tool_calls:
                function = tool_call.get("function") or {}
                resolved_name = resolve_tool_name(str(function.get("name", "")))
                parallel_key = "fork:Agent" if resolved_name == "fork:Agent" else None
                if current_batch and parallel_key != current_parallel_key:
                    maybe_result = await _run_tool_batch(current_batch)
                    if maybe_result is not None:
                        return maybe_result
                    current_batch = []
                current_batch.append(tool_call)
                current_parallel_key = parallel_key

            maybe_result = await _run_tool_batch(current_batch)
            if maybe_result is not None:
                return maybe_result

            # Inject any user messages that arrived while tools were executing.
            if await _inject_pending_user_messages():
                # The next loop iteration is the response to the supplement.
                turn_limit = max(turn_limit, turns_used + 1)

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
        # Preserve supplements that arrive during cancellation, failure, or
        # the tiny window after the final response check.
        await _inject_pending_user_messages()

        if plan_progress_tracker is not None and context.loop_name == "root":
            await plan_progress_tracker.finalize(
                conversation=list(conversation),
                final_output=final_output or last_output,
            )
