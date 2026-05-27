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
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any

logger = logging.getLogger(__name__)

if TYPE_CHECKING:
    from ..sessions.manager import SessionManager


_STEP_DIR_RE = re.compile(r"^step(\d+)[_-]")


class WhatIfRerunService:
    """Prepare a session for a what-if rerun; caller runs the agent loop."""

    def __init__(self, *, session_manager: SessionManager) -> None:
        self._session_manager = session_manager

    def plan(
        self,
        *,
        session_id: str,
        from_step: int,
        quotes: Sequence[dict[str, Any]],
        user_text: str,
        deprecate_entry_ids: Sequence[str],
    ) -> WhatIfRerunTransaction:
        """Build a rerun transaction without mutating session state yet."""
        return WhatIfRerunTransaction(
            service=self,
            session_id=session_id,
            from_step=from_step,
            deprecate_entry_ids=tuple(
                entry_id
                for entry_id in deprecate_entry_ids
                if isinstance(entry_id, str)
            ),
            prompt=self._compose_whatif_prompt(from_step, quotes, user_text),
        )

    def prepare(
        self,
        *,
        session_id: str,
        from_step: int,
        quotes: Sequence[dict[str, Any]],
        user_text: str,
        deprecate_entry_ids: Sequence[str],
    ) -> str:
        """Backward-compatible helper: apply immediately and return the prompt."""
        txn = self.plan(
            session_id=session_id,
            from_step=from_step,
            quotes=quotes,
            user_text=user_text,
            deprecate_entry_ids=deprecate_entry_ids,
        )
        txn.apply()
        return txn.prompt

    # ------------------------------------------------------------------
    # Step 1: logical deprecation of history entries
    # ------------------------------------------------------------------
    def _mark_history_deprecated(
        self,
        session_id: str,
        entry_ids: Sequence[str],
    ) -> list[str]:
        """Call HistoryStore.mark_deprecated with caller-provided ids.

        Ids are not derived on the server side (that'd require reimplementing
        the frontend's `useMessageStepMap` logic). JsonlHistoryStore filters
        unknown ids itself, so we pass through as-is.
        """
        if not entry_ids:
            return []
        store = self._session_manager.history_store(session_id)
        hook = getattr(store, "mark_deprecated", None)
        if not callable(hook):
            logger.warning(
                "history store for %s has no mark_deprecated; skipping", session_id
            )
            return []
        result = hook(list(entry_ids), "whatif_rerun")
        if isinstance(result, list):
            return [item for item in result if isinstance(item, str)]
        return []

    def _restore_history_deprecated(
        self,
        session_id: str,
        entry_ids: Sequence[str],
    ) -> list[str]:
        """Undo a previous mark_deprecated best-effort during rollback."""
        if not entry_ids:
            return []
        store = self._session_manager.history_store(session_id)
        hook = getattr(store, "restore_deprecated", None)
        if not callable(hook):
            logger.warning(
                "history store for %s has no restore_deprecated; skipping rollback",
                session_id,
            )
            return []
        result = hook(list(entry_ids), "whatif_rerun_failed")
        if isinstance(result, list):
            return [item for item in result if isinstance(item, str)]
        return []

    # ------------------------------------------------------------------
    # Step 2: rename stale artifact directories
    # ------------------------------------------------------------------
    def _rename_step_dirs_deprecated(
        self,
        session_id: str,
        from_step: int,
    ) -> list[tuple[Path, Path]]:
        """Rename step{N}_*/ → step{N}_*.deprecated_{ts}/ for N >= from_step.

        Non-fatal: logs and continues on any rename failure so a partial
        rename doesn't block the rerun itself.
        """
        workspace = self._session_manager.sandbox_workspace_for_session(session_id)
        if not workspace.is_dir():
            return []
        ts = int(time.time())
        renamed: list[tuple[Path, Path]] = []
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
                renamed.append((entry, target))
            except OSError as exc:
                logger.warning(
                    "failed to rename %s → %s during whatif rerun: %s",
                    entry,
                    target,
                    exc,
                )
        return renamed

    def _restore_step_dirs(
        self,
        renamed_dirs: Sequence[tuple[Path, Path]],
    ) -> bool:
        """Best-effort rename rollback for directories moved by what-if apply."""
        restored_any = False
        for original, deprecated in reversed(renamed_dirs):
            if original.exists() or not deprecated.exists():
                continue
            try:
                deprecated.rename(original)
                restored_any = True
            except OSError as exc:
                logger.warning(
                    "failed to restore %s → %s during whatif rollback: %s",
                    deprecated,
                    original,
                    exc,
                )
        return restored_any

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


@dataclass(slots=True)
class WhatIfRerunTransaction:
    """Deferred what-if mutation set with best-effort rollback."""

    service: WhatIfRerunService
    session_id: str
    from_step: int
    deprecate_entry_ids: tuple[str, ...]
    prompt: str
    applied_deprecated_ids: tuple[str, ...] = ()
    renamed_dirs: list[tuple[Path, Path]] = field(default_factory=list)
    applied: bool = False

    def apply(self) -> None:
        if self.applied:
            return
        try:
            self.applied_deprecated_ids = tuple(
                self.service._mark_history_deprecated(
                    self.session_id,
                    self.deprecate_entry_ids,
                )
            )
            self.renamed_dirs = self.service._rename_step_dirs_deprecated(
                self.session_id,
                self.from_step,
            )
            self.applied = True
        except Exception:
            self.rollback()
            raise

    def rollback(self) -> bool:
        restored_any = self.service._restore_step_dirs(self.renamed_dirs)
        restored_ids = self.service._restore_history_deprecated(
            self.session_id,
            self.applied_deprecated_ids,
        )
        self.renamed_dirs = []
        self.applied_deprecated_ids = ()
        self.applied = False
        return restored_any or bool(restored_ids)
