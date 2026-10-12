"""Headless chat orchestration helpers."""

from __future__ import annotations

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


_HEADLESS_BLOCKED_TOOLS = frozenset({"builtin:AskUserQuestion", "fork:Agent"})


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


def is_headless_delivered(loop_result: Any) -> bool:
    return (
        getattr(loop_result, "finish_reason", None) == "terminal_tool"
        and getattr(loop_result, "terminal_payload", None) is not None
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
