from __future__ import annotations

import asyncio
import json
import logging
import time
from dataclasses import asdict
from datetime import datetime, timezone
from typing import Any, Literal
from uuid import uuid4

from blade_agent.core.events import emit

from ..mode_helpers import is_planning_enter, is_planning_exit
from ..context import ContextBuilder
from ...prompting.context_projector import latest_visible_context_entries
from .archive import ARCHIVE_THRESHOLD_BYTES, Archiver
from .cut_point import find_cut_point
from .summarizer import Summarizer
from .token_budget import MessageTokenCounter, RoughMessageTokenCounter, should_compact
from .types import (
    ArchivedFile,
    ArchivedToolCall,
    ArchiveTransaction,
    CompactionConfig,
    CompactionResult,
    CompactionSkipped,
)

logger = logging.getLogger(__name__)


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
        token_counter: MessageTokenCounter | None = None,
    ) -> None:
        self._history_store = history_store
        self._context_builder = context_builder
        self._archiver = archiver
        self._summarizer = summarizer
        self._config = config
        self._event_handler = event_handler
        self._token_counter = token_counter or RoughMessageTokenCounter(
            supports_vision=config.supports_vision
        )
        # compaction_id → (UTC ISO 起点, monotonic 起点)，用于结算持久化区间。
        self._run_starts: dict[str, tuple[str, float]] = {}
        # 归档路径先采样起点、拿到 compaction_id 之后再登记，避免两条路径分叉。
        self._run_starts_pending: float | None = None
        self._state_path = archiver.session_dir / "compaction_state.json"

    def _run_timing(self, compaction_id: str) -> tuple[str | None, int | None]:
        """结算并清除该次压缩的 (started_at, duration_ms)；未记录时为 None。"""
        return self._peek_run_timing(compaction_id, pop=True)

    def _peek_run_timing(
        self, compaction_id: str, *, pop: bool = False
    ) -> tuple[str | None, int | None]:
        start = (
            self._run_starts.pop(compaction_id, None)
            if pop
            else self._run_starts.get(compaction_id)
        )
        if start is None:
            return None, None
        started_at, started_monotonic = start
        return started_at, max(0, round((time.monotonic() - started_monotonic) * 1000))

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
        return should_compact(
            messages,
            self._config,
            history_entries=history_entries,
            token_counter=self._token_counter,
        )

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

        # 压缩总区间包含归档与 token 计算，起点在进入 run 时采样；用 monotonic
        # 计时、wall clock 定位，两者同一执行边界（#2581 I2/A2）。
        run_started_at_monotonic = time.monotonic()
        run_started_at = datetime.now(timezone.utc).isoformat()
        entries = self._history_store.entries(branch_tip=branch_tip)
        if _planning_active(entries):
            raise CompactionSkipped("planning mode active")

        context_entries = _build_context_entries(
            self._context_builder,
            history_entries=entries,
            branch_tip=branch_tip,
        )
        messages = _canonical_messages(
            self._context_builder,
            context_entries,
            branch_tip=branch_tip,
        )
        active_context_messages = _active_context_messages(
            self._context_builder,
            context_entries,
            branch_tip=branch_tip,
        )
        tokens_before = await self._count_tokens_async(messages)
        compaction_id = uuid4().hex
        self._run_starts[compaction_id] = (run_started_at, run_started_at_monotonic)
        inline_result = None
        if tokens_before > self._config.trigger_threshold and (
            _is_single_user_turn(messages) or _has_large_regular_tool_result(messages)
        ):
            inline_result = self._archiver.inline_archive_messages(messages, compaction_id)
        if inline_result is not None and inline_result.archived_tool_calls:
            tokens_after = await self._count_tokens_async(inline_result.rewritten_messages)
            if tokens_after > self._config.trigger_threshold:
                if inline_result.txn is not None and not inline_result.txn.committed:
                    self._archiver.rollback(inline_result.txn)
                inline_result = None
            else:
                return self._commit_inline_archive_result(
                    session_id=session_id,
                    branch_tip=branch_tip,
                    compaction_id=compaction_id,
                    inline_result=inline_result,
                    tokens_before=tokens_before,
                    tokens_after=tokens_after,
                    trigger=trigger,
                )

        if inline_result is not None and inline_result.txn is not None and not inline_result.txn.committed:
            self._archiver.rollback(inline_result.txn)

        try:
            cut = await asyncio.to_thread(
                find_cut_point,
                messages,
                self._config,
                count_tokens=self._count_tokens,
                active_context_messages=active_context_messages,
            )
        except CompactionSkipped:
            tokens_before = await self._count_tokens_async(messages)
            if tokens_before <= self._config.trigger_threshold:
                raise
            # forced_retry 意味着 LLM 已经真的报了超窗错误，这是比 token 估算
            # 更权威的信号；tokens_before > context_window 是估算侧的兜底（LLM
            # 客户端未把超窗错误识别成 ContextLengthExceeded 时仍能自愈）。
            must_truncate = trigger == "forced_retry" or tokens_before > self._config.context_window
            if not must_truncate:
                # 超过触发线但切不出摘要段（所有轮次都在保留预算内，或用户轮
                # 不足两条）。对话还能正常发出去，跳过本轮压缩等历史增长，
                # 绝不做无摘要截断——否则配置窗口（如 ratio<0.5）或单用户轮
                # 的长 agent 会话会把整段历史静默替换成占位符。
                logger.warning(
                    "compaction skipped for session %s: %d tokens over trigger %d "
                    "but no valid cut point (kept_budget=%d, context_window=%d)",
                    session_id,
                    tokens_before,
                    self._config.trigger_threshold,
                    self._config.target_kept_budget,
                    self._config.context_window,
                )
                raise
            # 不截断就无法继续对话——最后手段
            logger.warning(
                "compaction truncation fallback for session %s: %d tokens, "
                "context window %d, trigger %s, no valid cut point",
                session_id,
                tokens_before,
                self._config.context_window,
                trigger,
            )
            summary_range = _summary_range_for_cut(context_entries, keep_from_index=len(context_entries))
            if _summary_range_includes_current_user(context_entries, summary_range):
                raise CompactionSkipped(
                    "无法在保留当前请求的前提下压缩上下文"
                )
            return await self._truncation_fallback(
                session_id=session_id,
                branch_tip=branch_tip,
                compaction_id=compaction_id,
                summary_range=summary_range,
                tokens_before=tokens_before,
                trigger=trigger,
                reason="对话已超出模型上下文限制且无法切分出摘要段",
            )
        # 注意：tokens_before 使用 cut.tokens_before（rough_estimate）以保持与 tokens_after
        # 同尺度可比；estimate_tokens 基于 LLM 真实 usage 的基线估算更精确，但与 rough 不可直接相除
        tokens_before = cut.tokens_before
        context_keep_from_index = _history_boundary_for_cut(
            context_entries,
            messages=messages,
            keep_from_message_index=cut.keep_from_index,
        )
        summary_range = _summary_range_for_cut(
            context_entries,
            keep_from_index=context_keep_from_index,
        )
        txn = None
        history_written = False
        summary_failed = False
        archived_files: list[ArchivedFile] = []
        emit(
            self._event_handler,
            "compaction:start",
            session_id=session_id,
            compaction_id=compaction_id,
            tokens_before=tokens_before,
            trigger=trigger,
            # 起点在进入 run 时已采样：进行中的压缩在时间模式下也要有真实起点，
            # 不能等到 end 才补上（#2581 A2）。
            started_at=run_started_at,
        )

        try:
            summary_messages = [
                message for message in messages[:cut.keep_from_index]
                if not message.get("_context")
            ]
            to_summarize = _with_serialize_indexes(summary_messages)
            archived_files = self._archiver.plan(to_summarize, compaction_id)
            txn = self._archiver.write(archived_files, to_summarize, compaction_id)
            try:
                summary = await self._summarizer.summarize(
                    to_summarize,
                    archived_files,
                    cancel_event=cancel_event,
                )
            except Exception:
                summary_failed = True
                raise
            content = _wrap_summary(summary)
            post_history = _with_rehydrated_context(
                [*({"role": "user", "content": content},), *messages[cut.keep_from_index:]],
                messages[:cut.keep_from_index],
                active_context_messages,
            )
            tokens_after = await self._count_tokens_async(post_history)
            compaction_started_at, compaction_duration_ms = self._run_timing(
                compaction_id
            )
            entry = {
                "kind": "compaction",
                "loop_name": "root",
                "message": {"role": "user", "content": content},
                "data": {
                    "compaction_id": compaction_id,
                    "archive_dir": self._archiver.archive_dir(compaction_id),
                    "archived_files": [asdict(archived_file) for archived_file in archived_files],
                    "summary_range": dict(summary_range),
                    "tokens_before": tokens_before,
                    "tokens_after": tokens_after,
                    "saved_ratio": 0.0 if tokens_before <= 0 else 1 - (tokens_after / tokens_before),
                    "trigger": trigger,
                    # 压缩总区间含归档与 token 计算，单列为"上下文压缩"，不混入
                    # assistant 模型请求平均（#2581 A2/I8）。
                    "started_at": compaction_started_at,
                    "duration_ms": compaction_duration_ms,
                },
            }
            self._archiver.commit(txn)
            self._reset_failure_count()
            new_branch_tip = self._history_store.append(entry, branch_tip=branch_tip)
            history_written = True
            emit(
                self._event_handler,
                "compaction:end",
                session_id=session_id,
                compaction_id=compaction_id,
                tokens_before=tokens_before,
                tokens_after=tokens_after,
                saved_ratio=0.0 if tokens_before <= 0 else 1 - (tokens_after / tokens_before),
                archived_count=len(archived_files),
                archived_files=[asdict(item) for item in archived_files],
                trigger=trigger,
                content=content,
                started_at=compaction_started_at,
                duration_ms=compaction_duration_ms,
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
            if txn is not None and not history_written:
                self._archiver.rollback(txn)
            abort_started_at, abort_duration_ms = self._run_timing(compaction_id)
            emit(
                self._event_handler,
                "compaction:abort",
                session_id=session_id,
                compaction_id=compaction_id,
                reason="user_cancel",
                started_at=abort_started_at,
                duration_ms=abort_duration_ms,
            )
            raise
        except Exception:
            try:
                state = self._load_state()
            except Exception:
                if txn is not None and not history_written:
                    self._archiver.rollback(txn)
                raise
            next_failures = state["consecutive_failures"] + 1
            if next_failures >= 3 and trigger == "forced_retry":
                # 降级为截断前必须把真实异常落日志：这是唯一能看到"成功"响应
                # 背后原因的地方（HTTP 层返回的是 200 + 占位摘要）。异常原文只
                # 到此为止——事件和会话历史都会流向共享观看者和分享链接，而
                # provider 异常里可能带内部地址、请求头甚至凭据。日志带上
                # compaction_id，研发可以拿会话里的 id 反查到这条堆栈。
                logger.exception(
                    "compaction summarize failed %d consecutive times for session %s "
                    "(compaction_id=%s), falling back to truncation",
                    next_failures,
                    session_id,
                    compaction_id,
                )
                # Only an archive fully written before a summary failure can be reused.
                keep_archive = summary_failed and txn is not None
                if txn is not None and not keep_archive and not history_written:
                    self._archiver.rollback(txn)
                return await self._truncation_fallback(
                    session_id=session_id,
                    branch_tip=branch_tip,
                    compaction_id=compaction_id,
                    summary_range=summary_range,
                    tokens_before=tokens_before,
                    trigger=trigger,
                    reason=f"摘要连续 {next_failures} 次生成失败",
                    prepared_txn=txn if keep_archive else None,
                    archived_files=archived_files if keep_archive else None,
                )
            if txn is not None and not history_written:
                self._archiver.rollback(txn)
            self._save_state(next_failures)
            # 同上：异常原文只进日志。这条事件会广播给共享观看者，
            # 前端也会把 reason 当"失败原因"展示给业务用户
            logger.warning(
                "compaction summarize failed (%d/3) for session %s (compaction_id=%s)",
                next_failures,
                session_id,
                compaction_id,
                exc_info=True,
            )
            error_started_at, error_duration_ms = self._run_timing(compaction_id)
            emit(
                self._event_handler,
                "compaction:error",
                session_id=session_id,
                compaction_id=compaction_id,
                reason=f"摘要生成失败（第 {next_failures} 次），稍后会自动重试",
                fallback_applied=False,
                started_at=error_started_at,
                duration_ms=error_duration_ms,
            )
            raise

    def archive_large_tool_results(
        self,
        *,
        session_id: str,
        branch_tip: str | None,
        context_entries: list[dict[str, Any]],
        trigger: Literal["auto", "manual", "forced_retry"],
    ) -> CompactionResult | None:
        if not self._config.enabled:
            return None

        # 这条路径也要登记起点，否则它写下的持久化区间是 null，刷新后与 live 不一致。
        self._run_starts_pending = time.monotonic()
        archive_started_at = datetime.now(timezone.utc).isoformat()
        messages = _canonical_messages(
            self._context_builder,
            context_entries,
            branch_tip=branch_tip,
        )
        if not _has_large_regular_tool_result(messages):
            return None

        tokens_before = self._count_tokens(messages)
        if tokens_before <= self._config.trigger_threshold:
            return None

        compaction_id = uuid4().hex
        if self._run_starts_pending is not None:
            self._run_starts[compaction_id] = (
                archive_started_at,
                self._run_starts_pending,
            )
            self._run_starts_pending = None
        inline_result = self._archiver.inline_archive_messages(messages, compaction_id)
        if not inline_result.archived_tool_calls:
            return None

        tokens_after = self._count_tokens(inline_result.rewritten_messages)
        return self._commit_inline_archive_result(
            session_id=session_id,
            branch_tip=branch_tip,
            compaction_id=compaction_id,
            inline_result=inline_result,
            tokens_before=tokens_before,
            tokens_after=tokens_after,
            trigger=trigger,
        )

    async def _truncation_fallback(
        self,
        *,
        session_id: str,
        branch_tip: str | None,
        compaction_id: str,
        summary_range: dict[str, str],
        tokens_before: int,
        trigger: str,
        reason: str,
        prepared_txn: ArchiveTransaction | None = None,
        archived_files: list[ArchivedFile] | None = None,
    ) -> CompactionResult:
        # summary_text 会写进会话历史并进入后续每次 LLM 请求，只放稳定的中文
        # 说明：异常原文可能含凭据、内部地址或用户数据，只走日志和实时事件；
        # 只有摘要阶段失败且已完整准备归档时才列出归档路径；其他截断路径的
        # 归档目录是空的。被移除的原始 entry 仍在会话历史文件里，
        # 只是 build_llm_context 不再把它们放进上下文。
        retained_files = archived_files or []
        summary_text = (
            f"早期对话未能生成摘要（{reason}），已从当前上下文移除；"
            "原始记录仍保留在会话历史中"
        )
        if retained_files:
            summary_text += (
                "。已准备的工具结果可按路径读取：\n"
                + self._archiver.build_archive_listing(retained_files)
            )
        placeholder = f"<compaction-summary>\n{summary_text}\n</compaction-summary>"
        txn = prepared_txn or self._archiver.write([], [], compaction_id)
        try:
            tokens_after = await self._count_tokens_async(
                [{"role": "user", "content": placeholder}]
            )
            compaction_started_at, compaction_duration_ms = self._run_timing(
                compaction_id
            )
            self._archiver.commit(txn)
            self._reset_failure_count()
            new_branch_tip = self._history_store.append(
                {
                    "kind": "compaction",
                    "loop_name": "root",
                    "message": {"role": "user", "content": placeholder},
                    "data": {
                        "compaction_id": compaction_id,
                        "archive_dir": self._archiver.archive_dir(compaction_id),
                        "archived_files": [asdict(item) for item in retained_files],
                        "summary_range": dict(summary_range),
                        "tokens_before": tokens_before,
                        "tokens_after": tokens_after,
                        "saved_ratio": 0.0 if tokens_before <= 0 else 1 - (tokens_after / tokens_before),
                        "trigger": trigger,
                        "fallback_applied": True,
                        "started_at": compaction_started_at,
                        "duration_ms": compaction_duration_ms,
                        # 只放给业务用户看的脱敏说明。这份 data 会经
                        # /api/share/{token} 原样返回给分享链接的查看者，
                        # 异常原文一律不进来
                        "fallback_reason": reason,
                    },
                },
                branch_tip=branch_tip,
            )
        except asyncio.CancelledError:
            self._archiver.rollback(txn)
            abort_started_at, abort_duration_ms = self._run_timing(compaction_id)
            emit(
                self._event_handler,
                "compaction:abort",
                session_id=session_id,
                compaction_id=compaction_id,
                reason="user_cancel",
                started_at=abort_started_at,
                duration_ms=abort_duration_ms,
            )
            raise
        except Exception:
            self._archiver.rollback(txn)
            self._save_state(3)
            raise
        emit(
            self._event_handler,
            "compaction:error",
            session_id=session_id,
            compaction_id=compaction_id,
            reason=reason,
            fallback_applied=True,
            started_at=compaction_started_at,
            duration_ms=compaction_duration_ms,
        )
        emit(
            self._event_handler,
            "compaction:end",
            session_id=session_id,
            compaction_id=compaction_id,
            tokens_before=tokens_before,
            tokens_after=tokens_after,
            saved_ratio=0.0 if tokens_before <= 0 else 1 - (tokens_after / tokens_before),
            archived_count=len(retained_files),
            archived_files=[asdict(item) for item in retained_files],
            trigger=trigger,
            content=placeholder,
            started_at=compaction_started_at,
            duration_ms=compaction_duration_ms,
        )
        return CompactionResult(
            compaction_id=compaction_id,
            new_branch_tip=new_branch_tip,
            summary_text=summary_text,
            archived_files=retained_files,
            tokens_before=tokens_before,
            tokens_after=tokens_after,
        )

    def _commit_inline_archive_result(
        self,
        *,
        session_id: str,
        branch_tip: str | None,
        compaction_id: str,
        inline_result: Any,
        tokens_before: int,
        tokens_after: int,
        trigger: str,
    ) -> CompactionResult:
        emit(
            self._event_handler,
            "compaction:start",
            session_id=session_id,
            compaction_id=compaction_id,
            tokens_before=tokens_before,
            trigger=trigger,
            started_at=self._run_starts.get(compaction_id, (None, 0.0))[0],
        )
        history_written = False
        try:
            if inline_result.txn is not None:
                self._archiver.commit(inline_result.txn)
            self._reset_failure_count()
            new_branch_tip = self._append_tool_result_archive_entry(
                branch_tip=branch_tip,
                compaction_id=compaction_id,
                archived_files=inline_result.archived_files,
                archived_tool_calls=inline_result.archived_tool_calls,
                tokens_before=tokens_before,
                tokens_after=tokens_after,
                trigger=trigger,
            )
            history_written = True
            content = _inline_archive_summary(len(inline_result.archived_files))
            inline_started_at, inline_duration_ms = self._run_timing(compaction_id)
            emit(
                self._event_handler,
                "compaction:end",
                session_id=session_id,
                compaction_id=compaction_id,
                tokens_before=tokens_before,
                tokens_after=tokens_after,
                saved_ratio=0.0 if tokens_before <= 0 else 1 - (tokens_after / tokens_before),
                archived_count=len(inline_result.archived_files),
                archived_files=[asdict(item) for item in inline_result.archived_files],
                trigger=trigger,
                content=content,
                started_at=inline_started_at,
                duration_ms=inline_duration_ms,
            )
            return CompactionResult(
                compaction_id=compaction_id,
                new_branch_tip=new_branch_tip,
                summary_text=content,
                archived_files=inline_result.archived_files,
                tokens_before=tokens_before,
                tokens_after=tokens_after,
            )
        except Exception:
            if inline_result.txn is not None and not history_written:
                self._archiver.rollback(inline_result.txn)
            raise

    def _count_tokens(self, messages: list[dict[str, Any]]) -> int:
        return self._token_counter.count_messages(messages).tokens

    async def _count_tokens_async(self, messages: list[dict[str, Any]]) -> int:
        return await asyncio.to_thread(self._count_tokens, messages)

    def _append_tool_result_archive_entry(
        self,
        *,
        branch_tip: str | None,
        compaction_id: str,
        archived_files: list[Any],
        archived_tool_calls: list[ArchivedToolCall],
        tokens_before: int,
        tokens_after: int,
        trigger: str,
    ) -> str:
        archive_started_at, archive_duration_ms = self._peek_run_timing(compaction_id)
        return self._history_store.append(
            {
                "kind": "tool_result_archive",
                "loop_name": "root",
                "data": {
                    "compaction_id": compaction_id,
                    "archive_dir": self._archiver.archive_dir(compaction_id),
                    "archived_files": [asdict(archived_file) for archived_file in archived_files],
                    "archived_tool_calls": [asdict(item) for item in archived_tool_calls],
                    "tokens_before": tokens_before,
                    "tokens_after": tokens_after,
                    "saved_ratio": 0.0 if tokens_before <= 0 else 1 - (tokens_after / tokens_before),
                    "trigger": trigger,
                    "strategy": "inline_archive",
                    "started_at": archive_started_at,
                    "duration_ms": archive_duration_ms,
                },
            },
            branch_tip=branch_tip,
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


def _inline_archive_summary(archived_count: int) -> str:
    return f"<compaction-summary>\n已归档 {archived_count} 个大型工具结果。\n</compaction-summary>"


def _is_single_user_turn(messages: list[dict[str, Any]]) -> bool:
    return sum(1 for message in messages if _is_real_user_message(message)) <= 1


def _has_large_regular_tool_result(messages: list[dict[str, Any]]) -> bool:
    tool_name_by_call_id = _tool_name_by_call_id(messages)
    for message in messages:
        if message.get("role") != "tool":
            continue
        if isinstance(message.get("_skill_origin"), dict):
            continue
        call_id = message.get("tool_call_id")
        tool_name = tool_name_by_call_id.get(call_id) if isinstance(call_id, str) else None
        if tool_name in {"Agent", "fork:Agent", "RunSkillTool"}:
            continue
        payload = json.dumps(message.get("content"), ensure_ascii=False)
        if len(payload.encode("utf-8")) > ARCHIVE_THRESHOLD_BYTES:
            return True
    return False


def _tool_name_by_call_id(messages: list[dict[str, Any]]) -> dict[str, str]:
    mapping: dict[str, str] = {}
    for message in messages:
        if message.get("role") != "assistant":
            continue
        tool_calls = message.get("tool_calls") or []
        if not isinstance(tool_calls, list):
            continue
        for tool_call in tool_calls:
            if not isinstance(tool_call, dict):
                continue
            call_id = tool_call.get("id")
            function = tool_call.get("function")
            if not isinstance(call_id, str) or not isinstance(function, dict):
                continue
            name = function.get("name")
            if isinstance(name, str) and name:
                mapping[call_id] = name
    return mapping


def _is_real_user_message(message: dict[str, Any]) -> bool:
    if message.get("role") != "user":
        return False
    if message.get("_context"):
        return False
    content = message.get("content")
    if isinstance(content, str) and content.lstrip().startswith("<compaction-summary>"):
        return False
    return True


def _with_serialize_indexes(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [
        {**_without_internal_fields(message), "_serialize_index": index}
        for index, message in enumerate(messages)
    ]


def _without_internal_fields(message: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in message.items() if not key.startswith("_")}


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
        if entry.get("kind")
        in {"message", "context", "planning_summary", "compaction"}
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


def _history_boundary_for_cut(
    context_entries: list[dict[str, Any]],
    *,
    messages: list[dict[str, Any]],
    keep_from_message_index: int,
) -> int:
    """Map the canonical cut back by persisted entry id, including data-only rows."""
    if keep_from_message_index <= 0:
        return 0
    kept = messages[keep_from_message_index:]
    first_kept_id = next(
        (
            message.get("_entry_id")
            for message in kept
            if isinstance(message.get("_entry_id"), str)
        ),
        None,
    )
    if first_kept_id is None:
        return len(context_entries)
    for index, entry in enumerate(context_entries):
        if entry.get("id") == first_kept_id:
            return index
    raise RuntimeError("failed to map canonical compaction cut point to history entry")


def _active_context_messages(
    context_builder: Any,
    context_entries: list[dict[str, Any]],
    *,
    branch_tip: str | None,
) -> list[dict[str, Any]]:
    latest = latest_visible_context_entries(context_entries)
    active_entries = [
        entry
        for entry in latest.values()
        if isinstance(entry.get("data"), dict)
        and entry["data"].get("action") != "removed"
    ]
    if not active_entries:
        return []
    return [
        message
        for message in _canonical_messages(
            context_builder,
            active_entries,
            branch_tip=branch_tip,
        )
        if message.get("_context")
    ]


def _canonical_messages(
    context_builder: Any,
    entries: list[dict[str, Any]],
    *,
    branch_tip: str | None,
) -> list[dict[str, Any]]:
    builder = getattr(context_builder, "build_llm_context_from_entries", None)
    if callable(builder):
        return builder(entries, branch_tip=branch_tip)
    # Minimal test doubles may expose only build_llm_context_entries.  Reuse
    # the production converter itself rather than maintaining a second one.
    return ContextBuilder._repair_openai_tool_sequences(  # noqa: SLF001
        ContextBuilder._entries_to_messages(entries),  # noqa: SLF001
    )


def _with_rehydrated_context(
    kept_messages: list[dict[str, Any]],
    cut_prefix: list[dict[str, Any]],
    active_context_messages: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    kept_ids = {
        message.get("_entry_id")
        for message in kept_messages
        if isinstance(message.get("_entry_id"), str)
    }
    prefix_ids = {
        message.get("_entry_id")
        for message in cut_prefix
        if isinstance(message.get("_entry_id"), str)
    }
    rehydrated = [
        message
        for message in active_context_messages
        if message.get("_entry_id") in prefix_ids
        and message.get("_entry_id") not in kept_ids
    ]
    if not rehydrated:
        return kept_messages
    direct_user_index = next(
        (
            index
            for index, message in enumerate(kept_messages)
            if message.get("role") == "user" and not message.get("_context")
        ),
        len(kept_messages),
    )
    return [
        *kept_messages[:direct_user_index],
        *rehydrated,
        *kept_messages[direct_user_index:],
    ]


def _summary_range_includes_current_user(
    context_entries: list[dict[str, Any]],
    summary_range: dict[str, str],
) -> bool:
    current_user_indices = [
        index
        for index, entry in enumerate(context_entries)
        if (
            str(entry.get("kind") or "message") == "message"
            and isinstance(entry.get("message"), dict)
            and entry["message"].get("role") == "user"
            and not entry["message"].get("_context")
        )
    ]
    if not current_user_indices:
        return False
    id_to_index = {
        entry.get("id"): index
        for index, entry in enumerate(context_entries)
        if isinstance(entry.get("id"), str)
    }
    end_index = id_to_index.get(summary_range.get("end_entry_id"))
    return end_index is not None and end_index >= current_user_indices[-1]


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
