"""Internal state types and helpers for the projection builder."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Callable

from .types import ContentBlock, MemoryRef, ToolCallProjection, TurnProjection

PAUSE_TOOL_NAMES = frozenset({"AskUserQuestion", "ExitPlanMode"})
VISIBLE_HISTORY_KINDS = frozenset(
    {
        "message",
        "tool_ui",
        "tool_bridge",
        "mode_change",
        "workspace_change",
        "planning_enter",
        "planning_exit",
        "plan_status",
        "planning_summary",
        "context",
        "compaction",
        "ask_user_answer",
        "child_pause",
        "memory_inject",
        "tool_result",
        "tool_result_archive",
    }
)


def _extract_text_from_content(content: Any) -> str:
    """从可能是 list 的多模态 content 中提取纯文本。"""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            p.get("text", "") for p in content
            if isinstance(p, dict) and p.get("type") == "text"
        )
    return str(content)


def tool_status_from_result(result: str | list) -> str:
    result_str = _extract_text_from_content(result)
    if '"Cancelled by user"' in result_str:
        return "cancelled"
    try:
        parsed = json.loads(result_str)
    except json.JSONDecodeError:
        return "done"
    if isinstance(parsed, dict):
        if parsed.get("error"):
            return "error"
        nested = parsed.get("result")
        if isinstance(nested, dict) and nested.get("error"):
            return "error"
    return "done"


def extract_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, dict) and item.get("type") == "text":
                parts.append(str(item.get("text", "")))
        return "".join(parts)
    return str(content)


def blocks_from_history_message(
    message: dict[str, Any],
    display_name_resolver: Callable[[str], str],
) -> list[ContentBlock]:
    """Build ContentBlock list from a persisted assistant message dict."""
    raw_blocks = message.get("_blocks")
    if isinstance(raw_blocks, list):
        blocks: list[ContentBlock] = []
        for raw in raw_blocks:
            if not isinstance(raw, dict):
                continue
            block_type = raw.get("type")
            if block_type == "thinking":
                blocks.append(
                    ContentBlock(type="thinking", content=raw.get("thinking", ""))
                )
            elif block_type == "text":
                blocks.append(ContentBlock(type="text", content=raw.get("text", "")))
            elif block_type == "tool_call":
                tool_name = str(raw.get("name") or "")
                blocks.append(
                    ContentBlock(
                        type="tool_use",
                        content=raw.get("arguments", ""),
                        tool_call_id=str(raw.get("id") or ""),
                        tool_name=tool_name,
                        display_name=display_name_resolver(tool_name),
                    )
                )
        return blocks

    blocks2: list[ContentBlock] = []
    if reasoning := message.get("_reasoning"):
        blocks2.append(ContentBlock(type="thinking", content=reasoning))
    content = message.get("content")
    if content not in (None, "", []):
        blocks2.append(ContentBlock(type="text", content=content))
    for tool_call in message.get("tool_calls", []) or []:
        if not isinstance(tool_call, dict):
            continue
        function = tool_call.get("function") or {}
        tool_name = str(function.get("name") or "")
        blocks2.append(
            ContentBlock(
                type="tool_use",
                content=str(function.get("arguments") or ""),
                tool_call_id=str(tool_call.get("id") or ""),
                tool_name=tool_name,
                display_name=display_name_resolver(tool_name),
            )
        )
    return blocks2


@dataclass(slots=True)
class TurnState:
    turn_id: str
    loop_id: str
    role: str
    model: str | None
    started_at: datetime
    context_window: int = 0
    blocks: list[ContentBlock] = field(default_factory=list)
    tool_calls: list[ToolCallProjection] = field(default_factory=list)
    usage: dict[str, Any] | None = None
    response_done: bool = False
    first_token_ms: int | None = None
    stream_duration_ms: int | None = None
    first_token_delivery_ms: float | None = None
    # 模型请求的真实时序：只由 payload 填充。缺失时保持 None，不用循环的
    # UI 生命周期时间冒充模型时长（#2581 A1/I1）。
    model_started_at: str | None = None
    model_duration_ms: int | None = None
    model_started_at_reported: bool = False
    memory_refs: list[MemoryRef] | None = None

    def snapshot(self, *, sequence: int, status: str, finished_at: datetime | None = None) -> TurnProjection:
        return TurnProjection(
            id=self.turn_id,
            sequence=sequence,
            turn_id=self.turn_id,
            loop_id=self.loop_id,
            role=self.role,  # type: ignore[arg-type]
            status=status,  # type: ignore[arg-type]
            # blocks / tool_calls 的元素一律按不可变对待（所有更新都通过
            # model_copy 替换列表项），快照只需复制列表本身，深拷贝在流式
            # 热路径上代价过高（#1142）。
            blocks=list(self.blocks),
            tool_calls=list(self.tool_calls),
            model=self.model,
            usage=None if self.usage is None else dict(self.usage),
            duration_ms=self.model_duration_ms,
            first_token_ms=self.first_token_ms,
            stream_duration_ms=self.stream_duration_ms,
            first_token_delivery_ms=self.first_token_delivery_ms,
            started_at=self.model_started_at or self.started_at.isoformat(),
            # 只有 payload 上报过起点才算真实时序；否则用的就是 loop:turn 的
            # UI 事件时间，标记出来供瀑布区分。
            has_reported_timing=self.model_started_at_reported,
            context_window=self.context_window,
            memory_refs=self.memory_refs,
        )
