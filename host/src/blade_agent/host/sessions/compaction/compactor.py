from __future__ import annotations

import asyncio
import json
from dataclasses import asdict
from datetime import datetime, timezone
from typing import Any, Literal
from uuid import uuid4

from blade_agent.core.events import emit

from ..mode_helpers import is_planning_enter, is_planning_exit
from .archive import Archiver
from .cut_point import find_cut_point
from .summarizer import Summarizer
from .token_budget import rough_estimate, should_compact
from .types import CompactionConfig, CompactionResult, CompactionSkipped


class Compactor:
    def __init__(
        self,
        *,
        history_store: Any,
        context_builder: Any,
        archiver: Archiver,
        summarizer: Summarizer,
        config: CompactionConfig,
        event_handler: Any = None,
    ) -> None:
        self._history_store = history_store
        self._context_builder = context_builder
        self._archiver = archiver
        self._summarizer = summarizer
        self._config = config
        self._event_handler = event_handler
        self._state_path = archiver.session_dir / "compaction_state.json"

    @property
    def enabled(self) -> bool:
        return self._config.enabled

    def should_run(
        self,
        messages: list[dict[str, Any]],
        *,
        history_entries: list[dict[str, Any]] | None = None,
    ) -> bool:
        if history_entries and _planning_active(history_entries):
            return False
        return should_compact(messages, self._config, history_entries=history_entries)

    async def run(
        self,
        *,
        session_id: str,
        branch_tip: str | None,
        cancel_event: asyncio.Event,
        trigger: Literal["auto", "manual", "forced_retry"],
    ) -> CompactionResult:
        if not self._config.enabled:
            raise CompactionSkipped("compaction disabled")

        entries = self._history_store.entries(branch_tip=branch_tip)
        if _planning_active(entries):
            raise CompactionSkipped("planning mode active")

        context_entries = _build_context_entries(
            self._context_builder,
            history_entries=entries,
            branch_tip=branch_tip,
        )
        messages = _messages_from_entries(context_entries)
        cut = find_cut_point(messages, self._config)
        # 注意：tokens_before 使用 cut.tokens_before（rough_estimate）以保持与 tokens_after
        # 同尺度可比；estimate_tokens 基于 LLM 真实 usage 的基线估算更精确，但与 rough 不可直接相除
        tokens_before = cut.tokens_before
        summary_range = _summary_range_for_cut(context_entries, keep_from_index=cut.keep_from_index)
        compaction_id = uuid4().hex
        txn = None
        emit(
            self._event_handler,
            "compaction:start",
            session_id=session_id,
            compaction_id=compaction_id,
            tokens_before=tokens_before,
            trigger=trigger,
        )

        try:
            to_summarize = _with_serialize_indexes(messages[: cut.keep_from_index])
            archived_files = self._archiver.plan(to_summarize, compaction_id)
            txn = self._archiver.write(archived_files, to_summarize, compaction_id)
            summary = await self._summarizer.summarize(
                to_summarize,
                archived_files,
                cancel_event=cancel_event,
            )
            content = _wrap_summary(summary)
            tokens_after = (
                rough_estimate(
                    [{"role": "user", "content": content}],
                    supports_vision=self._config.supports_vision,
                )
                + cut.tokens_kept
            )
            entry = {
                "kind": "compaction",
                "loop_name": "root",
                "message": {"role": "user", "content": content},
                "data": {
                    "compaction_id": compaction_id,
                    "archive_dir": f".agent/artifacts/{compaction_id}",
                    "archived_files": [asdict(archived_file) for archived_file in archived_files],
                    "summary_range": dict(summary_range),
                    "tokens_before": tokens_before,
                    "tokens_after": tokens_after,
                    "saved_ratio": 0.0 if tokens_before <= 0 else 1 - (tokens_after / tokens_before),
                    "trigger": trigger,
                },
            }
            new_branch_tip = self._history_store.append(entry, branch_tip=branch_tip)
            self._archiver.commit(txn)
            self._reset_failure_count()
            emit(
                self._event_handler,
                "compaction:end",
                session_id=session_id,
                compaction_id=compaction_id,
                tokens_before=tokens_before,
                tokens_after=tokens_after,
                saved_ratio=0.0 if tokens_before <= 0 else 1 - (tokens_after / tokens_before),
                archived_count=len(archived_files),
                trigger=trigger,
                content=content,
            )
            return CompactionResult(
                compaction_id=compaction_id,
                new_branch_tip=new_branch_tip,
                summary_text=summary,
                archived_files=archived_files,
                tokens_before=tokens_before,
                tokens_after=tokens_after,
            )
        except asyncio.CancelledError:
            if txn is not None:
                self._archiver.rollback(txn)
            emit(
                self._event_handler,
                "compaction:abort",
                session_id=session_id,
                compaction_id=compaction_id,
                reason="user_cancel",
            )
            raise
        except Exception as exc:
            if txn is not None:
                self._archiver.rollback(txn)
            state = self._load_state()
            next_failures = state["consecutive_failures"] + 1
            if next_failures >= 3:
                return self._truncation_fallback(
                    session_id=session_id,
                    branch_tip=branch_tip,
                    compaction_id=compaction_id,
                    summary_range=summary_range,
                    tokens_before=tokens_before,
                    trigger=trigger,
                )
            self._save_state(next_failures)
            emit(
                self._event_handler,
                "compaction:error",
                session_id=session_id,
                compaction_id=compaction_id,
                reason=str(exc),
                fallback_applied=False,
            )
            raise

    def _truncation_fallback(
        self,
        *,
        session_id: str,
        branch_tip: str | None,
        compaction_id: str,
        summary_range: dict[str, str],
        tokens_before: int,
        trigger: str,
    ) -> CompactionResult:
        placeholder = (
            "<compaction-summary>\n"
            f"早期对话因整理失败已省略，归档目录：.agent/artifacts/{compaction_id}\n"
            "</compaction-summary>"
        )
        txn = self._archiver.write([], [], compaction_id)
        try:
            tokens_after = rough_estimate(
                [{"role": "user", "content": placeholder}],
                supports_vision=self._config.supports_vision,
            )
            new_branch_tip = self._history_store.append(
                {
                    "kind": "compaction",
                    "loop_name": "root",
                    "message": {"role": "user", "content": placeholder},
                    "data": {
                        "compaction_id": compaction_id,
                        "archive_dir": f".agent/artifacts/{compaction_id}",
                        "archived_files": [],
                        "summary_range": dict(summary_range),
                        "tokens_before": tokens_before,
                        "tokens_after": tokens_after,
                        "saved_ratio": 0.0 if tokens_before <= 0 else 1 - (tokens_after / tokens_before),
                        "trigger": trigger,
                        "fallback_applied": True,
                    },
                },
                branch_tip=branch_tip,
            )
            self._archiver.commit(txn)
        except Exception:
            self._archiver.rollback(txn)
            self._save_state(3)
            raise
        self._reset_failure_count()
        emit(
            self._event_handler,
            "compaction:error",
            session_id=session_id,
            compaction_id=compaction_id,
            reason="fallback_applied",
            fallback_applied=True,
        )
        emit(
            self._event_handler,
            "compaction:end",
            session_id=session_id,
            compaction_id=compaction_id,
            tokens_before=tokens_before,
            tokens_after=tokens_after,
            saved_ratio=0.0 if tokens_before <= 0 else 1 - (tokens_after / tokens_before),
            archived_count=0,
            trigger=trigger,
            content=placeholder,
        )
        return CompactionResult(
            compaction_id=compaction_id,
            new_branch_tip=new_branch_tip,
            summary_text=f"早期对话因整理失败已省略，归档目录：.agent/artifacts/{compaction_id}",
            archived_files=[],
            tokens_before=tokens_before,
            tokens_after=tokens_after,
        )

    def _load_state(self) -> dict[str, Any]:
        if not self._state_path.exists():
            return {"consecutive_failures": 0, "last_failure_at": None}
        try:
            data = json.loads(self._state_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            return {"consecutive_failures": 0, "last_failure_at": None}
        return {
            "consecutive_failures": int(data.get("consecutive_failures", 0)),
            "last_failure_at": data.get("last_failure_at"),
        }

    def _save_state(self, consecutive_failures: int) -> None:
        self._write_state_file(
            {
                "consecutive_failures": consecutive_failures,
                "last_failure_at": datetime.now(timezone.utc).isoformat(),
            }
        )

    def _reset_failure_count(self) -> None:
        self._write_state_file({"consecutive_failures": 0, "last_failure_at": None})

    def _write_state_file(self, payload: dict[str, Any]) -> None:
        self._state_path.parent.mkdir(parents=True, exist_ok=True)
        temp_path = self._state_path.with_name(f".{self._state_path.name}.{uuid4().hex}.tmp")
        try:
            temp_path.write_text(
                json.dumps(payload, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
            temp_path.replace(self._state_path)
        except Exception:
            temp_path.unlink(missing_ok=True)
            raise


def _planning_active(history_entries: list[dict[str, Any]]) -> bool:
    depth = 0
    for entry in history_entries:
        if is_planning_enter(entry):
            depth += 1
        elif is_planning_exit(entry) and depth > 0:
            depth -= 1
    return depth > 0


def _wrap_summary(summary: str) -> str:
    return f"<compaction-summary>\n{summary.strip()}\n</compaction-summary>"


def _with_serialize_indexes(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [{**message, "_serialize_index": index} for index, message in enumerate(messages)]


def _build_context_entries(
    context_builder: Any,
    *,
    history_entries: list[dict[str, Any]],
    branch_tip: str | None,
) -> list[dict[str, Any]]:
    build_entries = getattr(context_builder, "build_llm_context_entries", None)
    if callable(build_entries):
        return [dict(entry) for entry in build_entries(branch_tip=branch_tip)]

    messages = context_builder.build_llm_context(branch_tip=branch_tip)
    return _fallback_context_entries(history_entries, messages)


def _fallback_context_entries(
    history_entries: list[dict[str, Any]],
    messages: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    candidates = [
        dict(entry)
        for entry in history_entries
        if entry.get("kind") in {"message", "planning_summary", "compaction"}
        and isinstance(entry.get("message"), dict)
    ]
    if len(candidates) == len(messages):
        return candidates

    matched: list[dict[str, Any]] = []
    search_start = 0
    for message in messages:
        for index in range(search_start, len(candidates)):
            candidate_message = candidates[index].get("message")
            if isinstance(candidate_message, dict) and candidate_message == message:
                matched.append(candidates[index])
                search_start = index + 1
                break
        else:
            raise RuntimeError("failed to map LLM context messages back to history entries")
    return matched


def _messages_from_entries(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
    result: list[dict[str, Any]] = []
    for entry in entries:
        message = entry.get("message")
        if isinstance(message, dict):
            result.append(dict(message))
    return result


def _summary_range_for_cut(
    context_entries: list[dict[str, Any]],
    *,
    keep_from_index: int,
) -> dict[str, str]:
    """
    生成本次 compaction 的 summary_range。要特别处理"二次压缩"的边界：
    - 若 summarized_entries[0] 是上一次的 compaction 条目（ContextBuilder 折叠结果），
      直接取其 id 会把 summary_range 起点锚到那个 compaction 节点本身 → 后续折叠时该
      compaction 之前的原始 raw 条目会被错误保留。
    - 正确做法：展开上一次 compaction 的 `data.summary_range.start_entry_id`，把本次
      start_entry_id 指向**最早的原始 raw 起点**，确保 summary_range 精确描述"本次摘要
      覆盖的所有 raw entry 闭区间"。
    """
    summarized_entries = context_entries[:keep_from_index]
    if not summarized_entries:
        raise RuntimeError("missing summarized entries for compaction summary range")

    first = summarized_entries[0]
    if first.get("kind") == "compaction":
        prior_range = first.get("data", {}).get("summary_range") if isinstance(first.get("data"), dict) else None
        if isinstance(prior_range, dict):
            start_entry_id = prior_range.get("start_entry_id")
        else:
            start_entry_id = first.get("id")
    else:
        start_entry_id = first.get("id")
    end_entry_id = summarized_entries[-1].get("id")
    if not isinstance(start_entry_id, str) or not isinstance(end_entry_id, str):
        raise RuntimeError("failed to resolve entry ids for compaction summary range")

    return {
        "start_entry_id": start_entry_id,
        "end_entry_id": end_entry_id,
    }
