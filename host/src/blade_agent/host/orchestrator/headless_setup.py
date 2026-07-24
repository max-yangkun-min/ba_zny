"""Headless chat orchestration helpers."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from ..sessions.modes import ToolFilter
from ..tool_host import (
    SUBMIT_RESULT_LLM_NAME,
    SUBMIT_RESULT_LOCAL_NAME,
    SUBMIT_RESULT_RUNTIME_NAME,
    DynamicToolEntry,
    MutableLoopToolRegistry,
    SubmitResultToolProvider,
)

HEADLESS_TERMINAL_TOOLS = {SUBMIT_RESULT_RUNTIME_NAME}

_HEADLESS_BLOCKED_TOOLS = frozenset({"builtin:AskUserQuestion", "fork:Agent"})
_NO_TOOL_CALL_REMINDER = (
    "当前是 headless 执行模式，必须调用 submit_result 工具交付最终结果。"
    "如果无法完成，请在 err_msg 字段写明原因。"
)


def build_headless_tool_filter(tool_filter: ToolFilter) -> ToolFilter:
    return ToolFilter(
        include_names=tool_filter.include_names,
        exclude_names=frozenset({*tool_filter.exclude_names, *_HEADLESS_BLOCKED_TOOLS}),
    )


def inject_submit_result_tool(
    mode_registry: MutableLoopToolRegistry,
    output_schema: dict[str, Any] | None,
    validator=None,  # noqa: ANN001
) -> None:
    provider = SubmitResultToolProvider(output_schema, validator)
    spec = provider.list_tools()[0]
    mode_registry.load_dynamic_tools(
        [
            DynamicToolEntry(
                runtime_name=SUBMIT_RESULT_RUNTIME_NAME,
                llm_name=SUBMIT_RESULT_LLM_NAME,
                local_name=SUBMIT_RESULT_LOCAL_NAME,
                spec=spec,
                provider=provider,
            )
        ]
    )


def make_no_tool_call_retry(max_retries: int = 2) -> Callable[[str], str | None]:
    retries = 0

    def on_no_tool_call(last_output: str) -> str | None:
        nonlocal retries
        del last_output
        retries += 1
        if retries > max_retries:
            return None
        return _NO_TOOL_CALL_REMINDER

    return on_no_tool_call


def is_headless_delivered(loop_result: Any) -> bool:
    return (
        getattr(loop_result, "finish_reason", None) == "terminal_tool"
        and getattr(loop_result, "terminal_payload", None) is not None
    )


@dataclass(frozen=True, slots=True)
class HeadlessOutcome:
    delivered: bool
    delivered_error: bool
    missing_result: bool
    empty_output: bool


def evaluate_headless_outcome(
    *,
    headless: bool,
    loop_result: Any,
    paused: bool,
) -> HeadlessOutcome:
    delivered = headless and is_headless_delivered(loop_result)
    delivered_error = delivered and _has_err_msg(getattr(loop_result, "terminal_payload", None))
    missing_result = headless and not delivered
    empty_output = not delivered and not paused and not (getattr(loop_result, "output", "") or "").strip()
    return HeadlessOutcome(
        delivered=delivered,
        delivered_error=delivered_error,
        missing_result=missing_result,
        empty_output=empty_output,
    )


def build_headless_end_result(
    *,
    loop_result: Any,
    output_schema: dict[str, Any] | None,
    empty_output: bool,
    diagnostic: str | None = None,
) -> dict[str, Any]:
    if is_headless_delivered(loop_result):
        return dict(getattr(loop_result, "terminal_payload", None) or {})

    err_msg = "未通过 submit_result 交付最终结果" if not empty_output else diagnostic or ""
    result = {"description": "提交缺失" if err_msg else "执行完成", "err_msg": err_msg}
    if output_schema is None:
        result["result"] = getattr(loop_result, "output", "") or ""
    return result


def build_headless_exception_result(
    *,
    error: Exception,
    output_schema: dict[str, Any] | None,
) -> dict[str, Any]:
    result = {"description": "执行失败", "err_msg": str(error)}
    if output_schema is None:
        result["result"] = ""
    return result


def _has_err_msg(payload: Any) -> bool:
    return (
        isinstance(payload, dict)
        and isinstance(payload.get("err_msg"), str)
        and payload["err_msg"].strip() != ""
    )
