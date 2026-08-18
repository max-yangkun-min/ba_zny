"""Langfuse tracing provider implementation."""

from __future__ import annotations

import logging
from typing import Any

logger = logging.getLogger(__name__)


def _normalize_usage(value: Any) -> dict[str, int] | None:
    if not isinstance(value, dict):
        return None
    usage: dict[str, int] = {}
    for key, raw in value.items():
        if isinstance(raw, bool):
            continue
        if isinstance(raw, int):
            usage[str(key)] = raw
    return usage or None


class LangfuseTracingProvider:
    """Report chat and LLM lifecycle events to Langfuse."""

    def __init__(
        self,
        public_key: str,
        secret_key: str,
        host: str | None = None,
    ) -> None:
        from langfuse import Langfuse

        self._client = Langfuse(
            public_key=public_key,
            secret_key=secret_key,
            host=host,
        )
        self._root_spans: dict[str, Any] = {}
        self._trace_ids: dict[str, str] = {}
        self._turn_spans: dict[tuple[str, str], Any] = {}
        self._turn_counts: dict[tuple[str, str], int] = {}
        self._generations: dict[tuple[str, str, str], Any] = {}
        self._gen_counters: dict[tuple[str, str], int] = {}
        self._tool_spans: dict[tuple[str, str, str], Any] = {}
        self._chat_metadata: dict[str, dict[str, Any]] = {}

    @staticmethod
    def _generation_key(chat_run_id: str, loop_name: str, llm_request_id: str, gen_index: int = 0) -> tuple[str, str, str]:
        return (chat_run_id, loop_name, llm_request_id or str(gen_index))

    @staticmethod
    def _tool_key(chat_run_id: str, loop_name: str, tool_call_id: str, tool_name: str) -> tuple[str, str, str]:
        return (chat_run_id, loop_name, tool_call_id or tool_name)

    def _trace_id_for(self, chat_run_id: str) -> str:
        trace_id = self._trace_ids.get(chat_run_id)
        if trace_id is not None:
            return trace_id
        trace_id = self._client.create_trace_id(seed=chat_run_id)
        self._trace_ids[chat_run_id] = trace_id
        return trace_id

    @staticmethod
    def _update_observation(observation: Any, **kwargs: Any) -> None:
        update = getattr(observation, "update", None)
        if callable(update):
            update(**kwargs)

    @staticmethod
    def _end_observation(observation: Any) -> None:
        end = getattr(observation, "end", None)
        if callable(end):
            end()

    def _end_turn_span(
        self,
        *,
        chat_run_id: str,
        loop_name: str,
        metadata: dict[str, Any] | None = None,
    ) -> None:
        span = self._turn_spans.pop((chat_run_id, loop_name), None)
        if span is None:
            return
        if metadata:
            self._update_observation(span, metadata=metadata)
        self._end_observation(span)

    def _ensure_turn_span(
        self, *, chat_run_id: str, loop_name: str, session_id: str | None = None
    ) -> Any:
        turn_key = (chat_run_id, loop_name)
        existing = self._turn_spans.get(turn_key)
        if existing is not None:
            return existing

        turn_index = self._turn_counts.get(turn_key, 0) + 1
        self._turn_counts[turn_key] = turn_index
        metadata = {"loop_name": loop_name, "turn_index": turn_index}
        root_span = self._root_spans.get(chat_run_id)
        if root_span is not None:
            span = root_span.start_observation(
                name=f"turn:{loop_name}",
                metadata=metadata,
                as_type="span",
            )
        else:
            # standalone 调用没有 on_chat_start，trace 不会被打上 session_id——
            # 只有这里能补上，否则 Langfuse 按会话过滤时永远找不到这条 trace。
            span = self._client.start_observation(
                trace_context={"trace_id": self._trace_id_for(chat_run_id)},
                name=f"turn:{loop_name}",
                metadata=metadata,
                as_type="span",
            )
            if session_id:
                update_trace = getattr(span, "update_trace", None)
                if callable(update_trace):
                    update_trace(session_id=session_id)
        self._turn_spans[turn_key] = span
        return span

    def on_chat_start(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        metadata: dict[str, Any],
    ) -> None:
        try:
            del loop_name
            root_span = self._client.start_observation(
                trace_context={"trace_id": self._trace_id_for(chat_run_id)},
                name="chat",
                input={"session_id": session_id, "chat_run_id": chat_run_id},
                metadata=metadata,
                as_type="span",
            )
            self._root_spans[chat_run_id] = root_span
            self._chat_metadata[chat_run_id] = dict(metadata)
            update_trace = getattr(root_span, "update_trace", None)
            if callable(update_trace):
                update_trace(
                    name="chat",
                    session_id=session_id,
                    metadata=metadata,
                )
        except Exception:
            logger.warning("Langfuse on_chat_start failed", exc_info=True)

    def on_chat_end(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        metadata: dict[str, Any],
    ) -> None:
        try:
            del loop_name
            merged_metadata = dict(self._chat_metadata.pop(chat_run_id, {}))
            merged_metadata.update(metadata)
            for key in tuple(self._generations):
                if key[0] == chat_run_id:
                    generation = self._generations.pop(key, None)
                    if generation is not None:
                        self._end_observation(generation)
            for key in tuple(self._tool_spans):
                if key[0] == chat_run_id:
                    span = self._tool_spans.pop(key, None)
                    if span is not None:
                        self._end_observation(span)
            for key in tuple(self._turn_spans):
                if key[0] == chat_run_id:
                    self._end_turn_span(
                        chat_run_id=chat_run_id,
                        loop_name=key[1],
                        metadata={"status": metadata.get("status", "completed")},
                    )
            root_span = self._root_spans.pop(chat_run_id, None)
            if root_span is not None:
                update_trace = getattr(root_span, "update_trace", None)
                if callable(update_trace):
                    update_trace(
                        name="chat",
                        session_id=session_id,
                        metadata=merged_metadata,
                    )
                self._update_observation(
                    root_span,
                    output={"status": metadata.get("status", "completed")},
                    metadata=merged_metadata,
                )
                self._end_observation(root_span)
            self._trace_ids.pop(chat_run_id, None)
            self._turn_counts = {
                key: value
                for key, value in self._turn_counts.items()
                if key[0] != chat_run_id
            }
            self._gen_counters = {
                key: value
                for key, value in self._gen_counters.items()
                if key[0] != chat_run_id
            }
        except Exception:
            logger.warning("Langfuse on_chat_end failed", exc_info=True)

    def on_llm_request(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None,
        model: str,
        llm_request_id: str = "",
    ) -> None:
        try:
            self._end_turn_span(
                chat_run_id=chat_run_id,
                loop_name=loop_name,
                metadata={"status": "completed"},
            )
            turn_span = self._ensure_turn_span(
                chat_run_id=chat_run_id,
                loop_name=loop_name,
                session_id=session_id,
            )
            gen_key = (chat_run_id, loop_name)
            gen_index = self._gen_counters.get(gen_key, 0) + 1
            self._gen_counters[gen_key] = gen_index
            generation = turn_span.start_observation(
                name=f"llm:{loop_name}",
                as_type="generation",
                model=model,
                input={"messages": messages, "tools": tools or []},
                metadata={"loop_name": loop_name, "gen_index": gen_index},
            )
            self._generations[
                self._generation_key(chat_run_id, loop_name, llm_request_id, gen_index)
            ] = generation
        except Exception:
            logger.warning("Langfuse on_llm_request failed", exc_info=True)

    def _pop_generation(
        self,
        chat_run_id: str,
        loop_name: str,
        llm_request_id: str,
    ) -> Any | None:
        gen_index = self._gen_counters.get((chat_run_id, loop_name), 0)
        if gen_index <= 0:
            return None
        return self._generations.pop(
            self._generation_key(chat_run_id, loop_name, llm_request_id, gen_index),
            None,
        )

    def _cleanup_standalone_call_state(self, chat_run_id: str, loop_name: str) -> None:
        """脱离完整 chat 生命周期的独立 LLM 调用（调用方从未调用
        on_chat_start，也永远不会调用 on_chat_end）成功或失败后都要在这里
        清理——这几个字典平时只在 on_chat_end 里清理，独立调用永远不会
        触发那条路径，每次调用都会用一个新的合成 chat_run_id 留下一条
        再也不会被清除的记录，长期运行会无限增长。有 root_span 说明这次
        调用寄生在正常的 chat 生命周期里，交给 on_chat_end 处理，这里不动。

        chat_run_id 为空字符串时不清理：调用方没带 X-Trace-Chat-Run-Id 时
        这里永远拿到空字符串，两个完全不相关的并发独立调用会共享同一个
        ("", loop_name) key——清理其中一个会把另一个仍在飞的调用的计数器
        提前清空，导致它的 _pop_generation 匹配失败、观测项永久悬空，比
        单纯不清理更糟（见 PR #1773 review 意见）。这种情况退回成"不清理、
        随进程生命周期留着"，和这个方法引入之前的行为一致，不是新增的泄漏。
        """
        if not chat_run_id or chat_run_id in self._root_spans:
            return
        self._trace_ids.pop(chat_run_id, None)
        turn_key = (chat_run_id, loop_name)
        self._turn_counts.pop(turn_key, None)
        self._gen_counters.pop(turn_key, None)

    def on_llm_response(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        response: dict[str, Any],
        duration_ms: float,
        llm_request_id: str = "",
    ) -> None:
        try:
            del session_id
            generation = self._pop_generation(chat_run_id, loop_name, llm_request_id)
            if generation is not None:
                self._update_observation(
                    generation,
                    output=response,
                    usage_details=_normalize_usage(response.get("_usage")),
                    metadata={"duration_ms": duration_ms, "loop_name": loop_name},
                )
                self._end_observation(generation)
            if chat_run_id not in self._root_spans:
                self._end_turn_span(
                    chat_run_id=chat_run_id,
                    loop_name=loop_name,
                    metadata={"status": "completed"},
                )
            self._cleanup_standalone_call_state(chat_run_id, loop_name)
        except Exception:
            logger.warning("Langfuse on_llm_response failed", exc_info=True)

    def on_llm_error(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        error: Exception,
        duration_ms: float,
        llm_request_id: str = "",
    ) -> None:
        try:
            del session_id
            generation = self._pop_generation(chat_run_id, loop_name, llm_request_id)
            if generation is not None:
                self._update_observation(
                    generation,
                    output={"error": str(error)},
                    level="ERROR",
                    status_message=str(error),
                    metadata={"duration_ms": duration_ms, "loop_name": loop_name},
                )
                self._end_observation(generation)
            self._end_turn_span(
                chat_run_id=chat_run_id,
                loop_name=loop_name,
                metadata={"status": "failed", "error": str(error)},
            )
            self._cleanup_standalone_call_state(chat_run_id, loop_name)
        except Exception:
            logger.warning("Langfuse on_llm_error failed", exc_info=True)

    def on_tool_start(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        tool_name: str,
        arguments: dict[str, Any],
        tool_call_id: str = "",
    ) -> None:
        try:
            turn_span = self._ensure_turn_span(
                chat_run_id=chat_run_id,
                loop_name=loop_name,
                session_id=session_id,
            )
            span = turn_span.start_observation(
                name=f"tool:{tool_name}",
                as_type="span",
                input=arguments,
                metadata={
                    "loop_name": loop_name,
                    "tool_call_id": tool_call_id,
                    "tool_name": tool_name,
                },
            )
            self._tool_spans[self._tool_key(chat_run_id, loop_name, tool_call_id, tool_name)] = span
        except Exception:
            logger.warning("Langfuse on_tool_start failed", exc_info=True)

    def on_tool_end(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        tool_name: str,
        result: str,
        is_error: bool,
        duration_ms: float,
        tool_call_id: str = "",
    ) -> None:
        try:
            del session_id
            span = self._tool_spans.pop(
                self._tool_key(chat_run_id, loop_name, tool_call_id, tool_name),
                None,
            )
            if span is not None:
                self._update_observation(
                    span,
                    output=str(result)[:2000],
                    level="ERROR" if is_error else "DEFAULT",
                    status_message=str(result) if is_error else None,
                    metadata={
                        "duration_ms": duration_ms,
                        "loop_name": loop_name,
                        "tool_call_id": tool_call_id,
                        "tool_name": tool_name,
                    },
                )
                self._end_observation(span)
        except Exception:
            logger.warning("Langfuse on_tool_end failed", exc_info=True)

    def get_extra_headers(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
    ) -> dict[str, str]:
        try:
            del session_id, chat_run_id, loop_name
            return {}
        except Exception:
            logger.warning("Langfuse get_extra_headers failed", exc_info=True)
            return {}

    def flush(self) -> None:
        try:
            self._client.flush()
        except Exception:
            logger.warning("Langfuse flush failed", exc_info=True)
