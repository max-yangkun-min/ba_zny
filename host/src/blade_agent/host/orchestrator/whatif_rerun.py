"""What-if rerun preparation (R5).

Given a user's "引用" on some step[N] and a follow-up question, this module
performs the three prep steps that must happen *before* the regular agent
loop kicks in:
1. Marks the step[N..END] messages as deprecated in history (so the LLM sees
   the "[已作废 · whatif 重跑]" prefix instead of reusing old conclusions).
2. Renames `step{N}_*/` directories to `.deprecated_{ts}/` so downstream steps
   cannot accidentally read stale artifact data.
3. Composes a new user message with an explicit "from from_step, re-derive
   the whole tail" instruction + the quoted excerpts + the user's text.

It intentionally **does not** run `ChatOrchestrator.chat()` itself — the
caller (socketio `chat:send` handler) takes the returned prompt and routes
it through the existing `engine.chat()` path, so all the surrounding
plumbing (event bridge, registry token, mode switching) is untouched.

Task-state reset intentionally NOT done here; see tasks.md §T72 for the
decision. Frontend provides "重跑中" visual feedback via
`useShipAttackStore.rerunningSteps`; plan_progress will flip each step back
to in_progress/done as the agent executes the retry.
"""

from __future__ import annotations

import logging
import re
import time
from collections.abc import Sequence
from typing import TYPE_CHECKING, Any

logger = logging.getLogger(__name__)

if TYPE_CHECKING:
    from ..sessions.manager import SessionManager


_STEP_DIR_RE = re.compile(r"^step(\d+)[_-]")


class WhatIfRerunService:
    """Prepare a session for a what-if rerun; caller runs the agent loop."""

    def __init__(self, *, session_manager: SessionManager) -> None:
        self._session_manager = session_manager

    def prepare(
        self,
        *,
        session_id: str,
        from_step: int,
        quotes: Sequence[dict[str, Any]],
        user_text: str,
        deprecate_entry_ids: Sequence[str],
    ) -> str:
        """Run the three prep steps; return the composed prompt.

        Side effects are committed eagerly (history mark + dir renames) so
        that by the time the caller invokes the regular chat path, the agent
        loop sees the "deprecated" state for step[N..END].
        """
        self._mark_history_deprecated(session_id, deprecate_entry_ids)
        self._rename_step_dirs_deprecated(session_id, from_step)
        return self._compose_whatif_prompt(from_step, quotes, user_text)

    # ------------------------------------------------------------------
    # Step 1: logical deprecation of history entries
    # ------------------------------------------------------------------
    def _mark_history_deprecated(
        self,
        session_id: str,
        entry_ids: Sequence[str],
    ) -> None:
        """Call HistoryStore.mark_deprecated with caller-provided ids.

        Ids are not derived on the server side (that'd require reimplementing
        the frontend's `useMessageStepMap` logic). JsonlHistoryStore filters
        unknown ids itself, so we pass through as-is.
        """
        if not entry_ids:
            return
        store = self._session_manager.history_store(session_id)
        hook = getattr(store, "mark_deprecated", None)
        if not callable(hook):
            logger.warning(
                "history store for %s has no mark_deprecated; skipping", session_id
            )
            return
        hook(list(entry_ids), "whatif_rerun")

    # ------------------------------------------------------------------
    # Step 2: rename stale artifact directories
    # ------------------------------------------------------------------
    def _rename_step_dirs_deprecated(
        self,
        session_id: str,
        from_step: int,
    ) -> None:
        """Rename step{N}_*/ → step{N}_*.deprecated_{ts}/ for N >= from_step.

        Non-fatal: logs and continues on any rename failure so a partial
        rename doesn't block the rerun itself.
        """
        workspace = self._session_manager.user_workspace(session_id)
        if not workspace.is_dir():
            return
        ts = int(time.time())
        for entry in workspace.iterdir():
            if not entry.is_dir():
                continue
            match = _STEP_DIR_RE.match(entry.name)
            if not match:
                continue
            try:
                step_num = int(match.group(1))
            except ValueError:
                continue
            if step_num < from_step:
                continue
            target = entry.with_name(f"{entry.name}.deprecated_{ts}")
            # Avoid clobbering on repeated reruns within the same second
            suffix = 0
            while target.exists():
                suffix += 1
                target = entry.with_name(f"{entry.name}.deprecated_{ts}_{suffix}")
            try:
                entry.rename(target)
            except OSError as exc:
                logger.warning(
                    "failed to rename %s → %s during whatif rerun: %s",
                    entry,
                    target,
                    exc,
                )

    # ------------------------------------------------------------------
    # Step 3: compose the prompt
    # ------------------------------------------------------------------
    @staticmethod
    def _compose_whatif_prompt(
        from_step: int,
        quotes: Sequence[dict[str, Any]],
        user_text: str,
    ) -> str:
        lines: list[str] = [
            f"以下消息和 step 产物标记为 deprecated_by_rerun，"
            f"请基于最新用户假设从 step{from_step} 开始完整重新推演，"
            f"不要复用旧结论。",
        ]
        if quotes:
            lines.append("")
            lines.append("[引用]")
            for q in quotes:
                step_num = q.get("step_number")
                label = q.get("section_label") or q.get("section") or "卡片"
                snapshot = q.get("content_snapshot") or ""
                lines.append(f"[步骤{step_num} · {label}]")
                lines.append(str(snapshot))
        if user_text:
            # 用显式标签分隔：前端解析 whatif prompt 时能准确定位 userText 起点，
            # 不会被 snapshot 内部的 markdown 空行误导（markdown 段落之间就有空行，
            # 不能用空行判边界）。
            lines.append("")
            lines.append("[用户输入]")
            lines.append(user_text)
        return "\n".join(lines)
