"""Core agent loop: call LLM -> process tool calls -> accumulate history -> repeat.

Supports:
- Background task result injection via outer loop (before stopping)
- Follow-up message queue for external message injection
"""

from __future__ import annotations

import asyncio
import json
from datetime import date
from typing import TYPE_CHECKING, Any, Callable

from ..config import LLMProfile
from ..events import EventHandler, emit
from ..hooks import HookContext, HookRunner
from ..llm import chat_completion
from ..mcp_client import McpClient
from ..tool_loader import ToolDef
from .background import BackgroundManager
from .compaction import CompactionSettings, apply_compaction, compact
from .plan_progress import PlanProgressTracker

if TYPE_CHECKING:
    from ..session import ConversationLog

MAX_TOOL_RETRIES = 3
_MAX_CONSECUTIVE_TEXT_TURNS = 3
_PAUSE_TOOLS = frozenset({"AskUserQuestion", "ExitPlanMode", "FinishTask"})

_DATE_REMINDER_TMPL = (
    "<system-reminder>\n"
    "# currentDate\n"
    "Today's date is {date}.\n\n"
    "IMPORTANT: this context may or may not be relevant to your tasks. "
    "You should not respond to this context unless it is highly relevant to your task.\n"
    "</system-reminder>"
)

_BG_TASK_COMPLETION_WAIT_SECONDS = 5.0


def _inject_date_reminder(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """在第一条 user message 内容开头注入当前日期提示（不持久化）。"""
    today = date.today().strftime("%Y-%m-%d")
    reminder = _DATE_REMINDER_TMPL.format(date=today)
    result = list(messages)
    for i, msg in enumerate(result):
        if msg.get("role") == "user":
            result[i] = {**msg, "content": f"{reminder}\n{msg['content']}"}
            break
    return result


def _build_fallback_summary(
    history: list[dict[str, Any]],
    actual_turns: int,
    max_turns: int,
    loop_name: str,
) -> str:
    call_map: dict[str, tuple[str, str]] = {}
    for msg in history:
        if msg.get("role") != "assistant":
            continue
        for tc in msg.get("tool_calls", []):
            fn = tc["function"]
            call_map[tc["id"]] = (fn["name"], fn.get("arguments", "{}"))

    records: list[tuple[str, str, str]] = []
    for msg in history:
        if msg.get("role") != "tool":
            continue
        tc_id = msg.get("tool_call_id", "")
        if tc_id not in call_map:
            continue
        tool_name, args_str = call_map[tc_id]
        result = msg.get("content", "")
        records.append((tool_name, args_str[:200], result[:200]))

    if actual_turns >= max_turns:
        header = f"[{loop_name}] max_turns ({max_turns}) exhausted."
    else:
        header = f"[{loop_name}] Completed {actual_turns} turn(s), but produced no text output."

    lines = [f"{header} Tool calls completed:", ""]
    for i, (name, args, result) in enumerate(records, 1):
        lines.append(f"{i}. `{name}({args})`")
        lines.append(f"   Result: {result}")
        lines.append("")
    if not records:
        lines.append("No tool calls were made.")
    return "\n".join(lines)


async def _execute_tool(
    fn_name: str,
    fn_args: dict[str, Any],
    builtin_tools: dict[str, Any],
    mcp_client: McpClient | None,
    tool_executor: Any,
    history: list[dict[str, Any]],
    hook_runner: HookRunner | None,
    hook_ctx: HookContext | None,
    plan_tracker: PlanProgressTracker | None = None,
) -> str:
    """执行单个工具调用，包含 PreToolUse / PostToolUse hook。

    返回工具结果字符串。如果被 hook deny，返回错误 JSON。
    """
    # --- PreToolUse hook ---
    if hook_runner and hook_ctx:
        pre = await hook_runner.check_pre_tool_use(hook_ctx, fn_name, fn_args)
        if pre.decision == "deny":
            return json.dumps({"error": f"Blocked by hook: {pre.reason}"})
        if pre.tool_input is not None:
            fn_args = pre.tool_input

    # 三路分发: builtin -> mcp -> executor -> not found
    # 内部路由键仅 builtin tools 使用，外部工具需要剥离以避免 schema 校验失败
    if fn_name in builtin_tools:
        result = await builtin_tools[fn_name](fn_args, history)
    elif mcp_client and mcp_client.has_tool(fn_name):
        external_args = {k: v for k, v in fn_args.items() if not k.startswith("_")}
        result = await mcp_client.call_tool(fn_name, external_args)
    elif tool_executor:
        external_args = {k: v for k, v in fn_args.items() if not k.startswith("_")}
        result = await tool_executor.execute_tool(fn_name, external_args)
    else:
        result = json.dumps({"error": f"Tool '{fn_name}' not found"})

    # --- PostToolUse hook ---
    if hook_runner and hook_ctx:
        post = await hook_runner.check_post_tool_use(hook_ctx, fn_name, fn_args, result)
        if post.decision == "deny":
            result = json.dumps({"error": f"Rejected by hook: {post.reason}"})
        elif post.tool_result is not None:
            result = post.tool_result

    # --- Plan progress tracking (PostToolUse timing) ---
    if plan_tracker and plan_tracker.should_trigger(fn_name):
        plan_tracker.schedule_update(fn_name, fn_args, result)

    return result


async def agent_loop(
    profile: LLMProfile,
    system_prompt: str,
    messages: list[dict[str, Any]],
    tool_defs: list[ToolDef],
    max_turns: int = 20,
    *,
    builtin_tools: dict[str, Any] | None = None,
    tool_executor: Any = None,
    mcp_client: McpClient | None = None,
    event_handler: EventHandler | None = None,
    session_id: str = "",
    session_path: str = "",
    session_name: str = "Agent",
    loop_name: str = "agent",
    conversation_log: ConversationLog | None = None,
    compaction_settings: CompactionSettings | None = None,
    bg_manager: BackgroundManager | None = None,
    get_follow_up_messages: Callable[[], list[dict[str, Any]]] | None = None,
    hook_runner: HookRunner | None = None,
    turn_offset: int = 0,
    stream_id: str = "root",
    cwd: str = "",
    require_tool_exit: bool = False,
    plan_tracker: PlanProgressTracker | None = None,
) -> tuple[str, list[dict[str, Any]], int, str | None]:
    """Run the agent loop until completion or max_turns.

    Outer loop: after inner loop wants to stop, check for:
    1. Completed background task results to inject
    2. Follow-up messages from external sources

    Returns (final_text_output, full_history, turns_used, pause_tool).
    ``pause_tool`` is the tool name (e.g. "AskUserQuestion", "ExitPlanMode")
    when the loop is paused waiting for user input, or None when not paused.
    """
    history = [{"role": "system", "content": system_prompt}] + _inject_date_reminder(
        list(messages)
    )
    builtin_tools = builtin_tools or {}
    last_text = ""
    pause_tool: str | None = None
    fail_counts: dict[str, int] = {}
    compaction_cfg = (
        compaction_settings if compaction_settings is not None else CompactionSettings()
    )

    actual_turns = 0
    turns_remaining = max_turns
    base_path = f"{session_path}/{loop_name}"

    # Hook context (shared across all hook invocations in this loop)
    _hook_ctx = (
        HookContext(
            history=history,
            session_id=session_id,
            cwd=cwd,
            _event_handler=event_handler,
        )
        if hook_runner
        else None
    )

    consecutive_text_turns = 0

    # Outer loop: continues if follow-up messages or bg task results arrive
    while True:
        # Inner loop: normal agent turn processing
        for turn in range(turns_remaining):
            actual_turns += 1
            emit(
                event_handler,
                "loop:turn",
                session_id,
                loop_name=loop_name,
                turn=turn_offset + actual_turns,
            )

            def _on_delta(delta: Any) -> None:
                emit(
                    event_handler,
                    "llm:content:delta",
                    session_id,
                    stream_id=stream_id,
                    loop_name=loop_name,
                    **delta.model_dump(exclude_none=True),
                )

            def _on_tool_call_created(tc: Any) -> None:
                emit(
                    event_handler,
                    "llm:tool_call:created",
                    session_id,
                    loop_name=loop_name,
                    **tc.model_dump(exclude_none=True),
                )

            def _on_reasoning_delta(text: str) -> None:
                emit(
                    event_handler,
                    "llm:thinking:delta",
                    session_id,
                    stream_id=stream_id,
                    loop_name=loop_name,
                    content=text,
                )

            assistant_msg = await chat_completion(
                profile,
                history,
                tool_defs,
                session_id=session_id,
                session_path=f"{base_path}/turn-{actual_turns - 1}",
                session_name=session_name,
                on_delta=_on_delta,
                on_tool_call_created=_on_tool_call_created,
                on_reasoning_delta=_on_reasoning_delta,
            )
            emit(
                event_handler,
                "llm:content:done",
                session_id,
                stream_id=stream_id,
                loop_name=loop_name,
            )
            history.append(assistant_msg)
            if conversation_log:
                conversation_log.append_message(assistant_msg, loop_name=loop_name)

            # Compaction check
            try:
                compaction_result = await compact(
                    profile,
                    history,
                    compaction_cfg,
                    event_handler=event_handler,
                    session_id=session_id,
                    session_path=session_path,
                    session_name=session_name,
                    loop_name=loop_name,
                )
                if compaction_result:
                    history = apply_compaction(history, compaction_result)
            except Exception:
                pass  # non-fatal

            if assistant_msg.get("content"):
                last_text = assistant_msg["content"]

            tool_calls = assistant_msg.get("tool_calls")

            # Single event for complete LLM response -- payload mirrors
            # ChatCompletionMessage structure (from OpenAI SDK)
            response_payload: dict[str, Any] = {
                k: v
                for k, v in assistant_msg.items()
                if not k.startswith("_") and v is not None
            }
            if assistant_msg.get("_reasoning"):
                response_payload["reasoning"] = assistant_msg["_reasoning"]
            if assistant_msg.get("_usage"):
                response_payload["usage"] = assistant_msg["_usage"]
            if assistant_msg.get("_finish_reason"):
                response_payload["finish_reason"] = assistant_msg["_finish_reason"]
            emit(
                event_handler,
                "llm:response:done",
                session_id,
                loop_name=loop_name,
                **response_payload,
            )

            if not tool_calls:
                if require_tool_exit:
                    consecutive_text_turns += 1
                    if consecutive_text_turns == _MAX_CONSECUTIVE_TEXT_TURNS:
                        reminder = {
                            "role": "user",
                            "content": (
                                "<system-reminder>"
                                f"你已连续 {consecutive_text_turns} 轮仅输出文本而未调用任何工具。"
                                "请调用 FinishTask 提交总结，或调用其他工具继续执行任务。"
                                "</system-reminder>"
                            ),
                        }
                        history.append(reminder)
                        if conversation_log:
                            conversation_log.append_message(
                                reminder, loop_name=loop_name
                            )
                    continue
                if hook_runner:
                    assert _hook_ctx is not None
                    stop_result = await hook_runner.check_stop(_hook_ctx, last_text)
                    if stop_result.decision == "deny":
                        deny_msg = {"role": "user", "content": stop_result.reason}
                        history.append(deny_msg)
                        if conversation_log:
                            conversation_log.append_message(
                                deny_msg, loop_name=loop_name
                            )
                        continue
                break

            consecutive_text_turns = 0

            # Split Agent (fork) vs non-Agent calls for parallel execution
            fork_calls = [
                (i, tc)
                for i, tc in enumerate(tool_calls)
                if tc["function"]["name"] == "Agent"
            ]
            non_fork_calls = [
                (i, tc)
                for i, tc in enumerate(tool_calls)
                if tc["function"]["name"] != "Agent"
            ]

            tool_results: dict[int, dict] = {}

            # Non-fork: sequential
            for idx, tc in non_fork_calls:
                tc_id = tc["id"]
                fn_name = tc["function"]["name"]
                fn_args_raw = tc["function"]["arguments"]
                try:
                    fn_args = json.loads(fn_args_raw) if fn_args_raw.strip() else {}
                except json.JSONDecodeError:
                    fn_args = {}
                fn_args["_tool_call_id"] = tc_id
                fn_args["_loop_name"] = loop_name

                result = await _execute_tool(
                    fn_name,
                    fn_args,
                    builtin_tools,
                    mcp_client,
                    tool_executor,
                    history,
                    hook_runner,
                    _hook_ctx,
                    plan_tracker,
                )
                tool_results[idx] = {
                    "role": "tool",
                    "tool_call_id": tc_id,
                    "content": result,
                }

            # Fork: parallel
            if fork_calls:

                async def _run_fork(idx: int, tc: dict) -> tuple[int, dict]:
                    tc_id = tc["id"]
                    fn_args_raw = tc["function"]["arguments"]
                    try:
                        fn_args = json.loads(fn_args_raw) if fn_args_raw.strip() else {}
                    except json.JSONDecodeError:
                        fn_args = {}
                    fn_args["_tool_call_id"] = tc_id
                    fn_args["_loop_name"] = loop_name
                    result = await _execute_tool(
                        "Agent",
                        fn_args,
                        builtin_tools,
                        mcp_client,
                        tool_executor,
                        history,
                        hook_runner,
                        _hook_ctx,
                        plan_tracker,
                    )
                    return idx, {
                        "role": "tool",
                        "tool_call_id": tc_id,
                        "content": result,
                    }

                fork_results = await asyncio.gather(
                    *[_run_fork(idx, tc) for idx, tc in fork_calls]
                )
                for idx, msg in fork_results:
                    tool_results[idx] = msg

            # Append in original order
            for idx in sorted(tool_results):
                tool_msg = tool_results[idx]
                history.append(tool_msg)
                if conversation_log:
                    conversation_log.append_message(tool_msg, loop_name=loop_name)
                tc = tool_calls[idx]
                fn_name = tc["function"]["name"]

                emit(
                    event_handler,
                    "tool:result:done",
                    session_id,
                    loop_name=loop_name,
                    tool_call_id=tc["id"],
                    function={"name": fn_name},
                    content=tool_msg["content"]
                    if isinstance(tool_msg["content"], str)
                    else "",
                )
                if fn_name in {"Write", "Edit", "RunSkillTool"}:
                    emit(
                        event_handler,
                        "workspace:changed",
                        session_id,
                        loop_name=loop_name,
                        tool_call_id=tc["id"],
                        function={"name": fn_name},
                    )

                # Detect repeated failures
                fn_args_raw = tc["function"]["arguments"]
                result_content = tool_msg["content"]
                if '"error"' in result_content:
                    fail_key = f"{fn_name}:{fn_args_raw}"
                    fail_counts[fail_key] = fail_counts.get(fail_key, 0) + 1
                    if fail_counts[fail_key] >= MAX_TOOL_RETRIES:
                        hint_msg = {
                            "role": "user",
                            "content": f"Tool {fn_name} failed {MAX_TOOL_RETRIES}x with same args. "
                            f"Please try different parameters or skip this step.",
                        }
                        history.append(hint_msg)
                        if conversation_log:
                            conversation_log.append_message(
                                hint_msg, loop_name=loop_name
                            )
                        fail_counts[fail_key] = 0
                else:
                    fail_counts.pop(f"{fn_name}:{fn_args_raw}", None)

            # Check if a pause-triggering tool was called (skip if tool returned error)
            pause_tool = None
            for tc in tool_calls:
                fn = tc["function"]["name"]
                if fn not in _PAUSE_TOOLS:
                    continue
                result_msg = tool_results.get(
                    next(i for i, t in enumerate(tool_calls) if t is tc)
                )
                if result_msg and '"error"' in result_msg.get("content", ""):
                    continue
                pause_tool = fn
                break
            if pause_tool:
                break

        # --- Outer loop: check for follow-up messages before stopping ---

        if pause_tool:
            break

        # 1. Drain completed background tasks (skip those agent already read)
        follow_ups: list[dict[str, Any]] = []

        if bg_manager:
            completed = bg_manager.drain_completed()
            if not completed and bg_manager.has_running():
                await bg_manager.wait_for_completion(
                    timeout=_BG_TASK_COMPLETION_WAIT_SECONDS
                )
                completed = bg_manager.drain_completed()
            if completed:
                task_ids = [r["task_id"] for r in completed]
                parts = [
                    "<system-notification>\n"
                    "以下后台任务已完成。这是自动通知，不是新的用户请求。\n"
                    "如果你已经处理过这些结果，简要确认即可，不要重新规划或启动新任务。"
                ]
                for r in completed:
                    parts.append(
                        f"\n## [{r['task_id']}] `{r['command']}`\n"
                        f"Status: {r['status']} (exit code: {r['exit_code']}, "
                        f"{r['elapsed_seconds']}s)\n"
                        f"Output (last lines):\n```\n{r['output_tail']}\n```"
                    )
                parts.append("</system-notification>")
                follow_ups.append(
                    {
                        "role": "user",
                        "content": "\n".join(parts),
                    }
                )
                emit(
                    event_handler,
                    "bg:tasks_completed",
                    session_id,
                    task_ids=task_ids,
                    count=len(completed),
                    loop_name=loop_name,
                )

        # 2. Check external follow-up messages
        if get_follow_up_messages:
            external = get_follow_up_messages()
            if external:
                follow_ups.extend(external)

        if follow_ups:
            for msg in follow_ups:
                history.append(msg)
                if conversation_log:
                    conversation_log.append_message(msg, loop_name=loop_name)
            # Continue with more turns (turn numbers keep incrementing)
            turns_remaining = max(max_turns - actual_turns, 5)
            continue

        # No follow-ups: actually stop
        break

    if not last_text:
        last_text = _build_fallback_summary(history, actual_turns, max_turns, loop_name)

    if plan_tracker is not None:
        await plan_tracker.finalize()

    return last_text, history, actual_turns, pause_tool
