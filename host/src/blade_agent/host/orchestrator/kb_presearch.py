"""把 chat:send 的知识库预检索落成一次真实的 kb_search 工具调用记录。

用户在消息里 @ 了知识库时，服务端会先用原话搜一把（见
`server/knowledge_context.py`）。以前这份结果只被格式化成文本拼在用户消息
前，前端拿不到任何结构化数据——没有证据卡片，回答里的 [n] 也点不开。

这里把同一份结果补成引擎自己产出工具调用时的那套记录：
`loop:turn` → `llm:tool_call:created` → `llm:response:done` → `tool:start` →
`tool:result:done` 五个事件，加上落盘的一条 assistant 消息（带 tool_calls）和一条
`role:"tool"` 的结果消息，以及一对 tracing 的 `on_tool_start`/`on_tool_end` 回调。
`tool:start` 不在 bridge 的转发列表里（`server/bridge.py` 的
`_RAW_FORWARDED_EVENTS`），前端看不到、不会重复渲染，但 tracing provider 消费它
对应的那对回调——不发的话 Langfuse 里会缺一段 kb_search 的 span，历史和 UI 却
显示这次检索完成了。形状和引擎自己的记录完全同构，
所以前端的实时投影、`GET /turns`（Python 投影）、`GET /messages`（TS 侧投影）
三条路都不用改就能读到，`citations.ts` 的 `buildCitationsFromToolCalls` 也天然
把它算进本轮证据。

几个不能踩的点：
- assistant 消息**不能**带 `_error`：`projections/_builder_helpers.py` 一看到它
  就会把 tool_calls 整个清空，刷新后卡片和角标会凭空消失。检索失败是记在工具
  结果上的（`{"error": ...}`），跟引擎自己的失败工具一致。
- 工具结果用 `role:"tool"` 的 message 形态，不用 `kind:"tool_result"`：
  `sessions/history.py` 的 `EXTERNALIZED_MESSAGE_KINDS` 不含 `tool_result`，
  而一次检索默认 8 条 × 每条最多 1200 字符，很容易超过 10KB 外部化阈值。
- 编号走 `EngineSkillMixin.allocate_kb_citation_range`：预检索是本轮第一次检索，
  拿最靠前的编号段，模型后续自己调 kb_search 接着往下排，不会撞号。
"""

from __future__ import annotations

import json
import logging
import uuid
from collections.abc import Callable
from typing import Any

from blade_agent.core.events import emit

from blade_agent.core.protocols.tracing import TracingProvider

from ..knowledge_base import (
    KB_SEARCH_RUNTIME_NAME,
    KB_SEARCH_TOOL_NAME,
    KnowledgePresearch,
    build_presearch_tool_arguments,
    build_presearch_tool_output,
)

logger = logging.getLogger(__name__)


def _persist_and_append(
    entry: dict[str, Any],
    llm_history: list[dict[str, Any]],
    persist_entry: Callable[[str, dict[str, Any]], str],
) -> str:
    """和 `core/runtime/loop.py` 的 `_append_entry` 同一套顺序：先落盘拿 entry_id，
    回填 `_entry_id` 再进对话历史——压缩 / 重水合靠这个字段把上下文里的消息映射
    回持久化条目。"""
    entry_id = persist_entry("root", entry)
    if entry_id:
        entry["_entry_id"] = entry_id
    llm_history.append(entry)
    return entry_id


def inject_presearch_tool_call(
    presearch: KnowledgePresearch,
    *,
    session_id: str,
    llm_history: list[dict[str, Any]],
    persist_entry: Callable[[str, dict[str, Any]], str],
    allocate_citation_range: Callable[[str, int], int] | None,
    event_handler: Any,
    model: str | None = None,
    context_window: int = 0,
    tracing_provider: TracingProvider | None = None,
    chat_run_id: str = "",
) -> str:
    """注入一次系统发起的 kb_search 记录，返回这条合成 turn 的 id。

    `llm_history` 会被就地追加两条运行时消息——模型必须在这一轮就看到检索结果，
    而且下一轮从历史重建出的上下文要和这一轮真正发出去的一字不差，否则
    provider 的前缀缓存会从这里往后整段失效。
    """
    tool_call_id = f"call_{uuid.uuid4().hex}"
    turn_id = str(uuid.uuid4())
    hits = presearch.hits
    start_index = (
        allocate_citation_range(session_id, len(hits))
        if allocate_citation_range is not None and hits is not None
        else 1
    )
    arguments = build_presearch_tool_arguments(presearch)
    # `tool:start` / tracing 拿的是解析后的参数字典（真实路径传的是 exec_arguments），
    # 事件与落盘记录共用同一串 JSON，两边不会漂。
    tool_arguments: dict[str, Any] = json.loads(arguments)
    output = build_presearch_tool_output(presearch, start_index=start_index)
    is_error = hits is None

    emit(
        event_handler,
        "loop:turn",
        session_id,
        loop_name="root",
        turn=0,
        turn_id=turn_id,
        model=model,
        context_window=context_window,
    )
    tool_call = {
        "id": tool_call_id,
        "type": "function",
        "function": {"name": KB_SEARCH_TOOL_NAME, "arguments": arguments},
    }
    emit(
        event_handler,
        "llm:tool_call:created",
        session_id,
        loop_name="root",
        id=tool_call_id,
        function={"name": KB_SEARCH_TOOL_NAME, "arguments": arguments},
    )
    assistant_message: dict[str, Any] = {
        "role": "assistant",
        "content": "",
        "tool_calls": [tool_call],
        # 落盘后 entry_id == turn_id，和引擎自己的 assistant 记录一样：实时投影
        # 用 turn_id、刷新后的投影用 entry_id，两边指向同一个 turn 才不会在刷新
        # 时抖成两条。
        "_turn_id": turn_id,
    }
    _persist_and_append(assistant_message, llm_history, persist_entry)
    emit(
        event_handler,
        "llm:response:done",
        session_id,
        loop_name="root",
        content="",
        tool_calls=[tool_call],
        finish_reason="tool_calls",
    )

    # 真实工具调用会发 `tool:start` 并调 tracing 的 on_tool_start/on_tool_end。
    # 合成记录照做，否则 trace 里没有这次检索的 span。
    emit(
        event_handler,
        "tool:start",
        session_id,
        loop_name="root",
        tool_call_id=tool_call_id,
        tool_name=KB_SEARCH_RUNTIME_NAME,
        arguments=tool_arguments,
    )
    if tracing_provider is not None and chat_run_id:
        try:
            tracing_provider.on_tool_start(
                session_id=session_id,
                chat_run_id=chat_run_id,
                loop_name="root",
                tool_name=KB_SEARCH_RUNTIME_NAME,
                arguments=tool_arguments,
                tool_call_id=tool_call_id,
            )
        except Exception:
            logger.debug("kb presearch tracing on_tool_start failed", exc_info=True)

    tool_message: dict[str, Any] = {
        "role": "tool",
        "tool_call_id": tool_call_id,
        "name": KB_SEARCH_RUNTIME_NAME,
        "content": output,
    }
    if presearch.duration_ms is not None:
        tool_message["_duration_ms"] = presearch.duration_ms
    _persist_and_append(tool_message, llm_history, persist_entry)
    emit(
        event_handler,
        "tool:result:done",
        session_id,
        loop_name="root",
        tool_call_id=tool_call_id,
        function={"name": KB_SEARCH_RUNTIME_NAME},
        content=output,
        is_error=is_error,
        duration_ms=presearch.duration_ms,
        skill_origin=None,
        ran_in_parallel=None,
    )
    if tracing_provider is not None and chat_run_id:
        try:
            tracing_provider.on_tool_end(
                session_id=session_id,
                chat_run_id=chat_run_id,
                loop_name="root",
                tool_name=KB_SEARCH_RUNTIME_NAME,
                result=output,
                is_error=is_error,
                duration_ms=float(presearch.duration_ms or 0),
                tool_call_id=tool_call_id,
            )
        except Exception:
            logger.debug("kb presearch tracing on_tool_end failed", exc_info=True)
    return turn_id
