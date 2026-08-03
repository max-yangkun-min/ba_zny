"""Skill-editor checkpoint helpers split out to keep PyArmor units small."""

from __future__ import annotations

import logging
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from blade_agent.core.events import emit

from ._async_io import run_sync_cancellation_safe
from .checkpoints import (
    ROOT_SNAPSHOT_KEY,
    SKILL_EDITOR_SOLUTION_ID,
    FileSnapshotStore,
    is_file_checkpoints_enabled,
)

logger = logging.getLogger(__name__)


class CheckpointHelperMixin:
    def _file_checkpoints_active(self, session_id: str) -> bool:
        """Gate: feature flag on AND this is a skill_editor session."""
        if not is_file_checkpoints_enabled():
            return False
        info = self._session_manager.index.get(session_id)
        return bool(
            info and getattr(info, "solution_id", None) == SKILL_EDITOR_SOLUTION_ID
        )

    def _file_snapshot_store(self, session_id: str) -> FileSnapshotStore:
        root = self._session_manager.blade_meta_dir(session_id) / "file-snapshots"
        return FileSnapshotStore(root)

    def _skill_data_dir(self, session_id: str) -> Path:
        # Persistent skill_editor sessions resolve skill_data under the shared
        # user home, so use the sandbox workspace, NOT user_workspace().
        return self.get_session_sandbox(session_id) / "skill_data"

    def _reject_rewind_if_chat_running(self, session_id: str) -> None:
        """Reject a destructive rewind/restore if a chat turn is still active.

        The running agent still holds the branch tip and keeps appending; a
        truncate or file restore now would orphan history or get overwritten.
        The picker disables this while streaming, but another tab / direct API
        bypasses the UI, so the backend must guard too.
        """
        chat_task = self._chat_orchestrator.running_tasks.get(session_id)
        if chat_task is not None and not chat_task.done():
            raise ValueError("会话正在进行中，请等待本轮结束后再回溯")

    @contextmanager
    def _file_checkpoint_operation(self, session_id: str) -> Iterator[None]:
        """Make a file restore/rewind mutually exclusive with new chat runs."""

        self._reject_rewind_if_chat_running(session_id)
        preparing_chats = self._chat_orchestrator._chat_entry_operations
        active = self._chat_orchestrator._file_checkpoint_operations
        if session_id in preparing_chats:
            raise ValueError("会话正在进行中，请等待本轮结束后再回溯")
        if session_id in active:
            raise ValueError("会话正在执行回溯，请等待操作完成")
        active.add(session_id)
        try:
            yield
        finally:
            active.discard(session_id)

    @contextmanager
    def _chat_operation(self, session_id: str) -> Iterator[None]:
        """Reserve a session before chat preparation can write history/files."""

        active_files = self._chat_orchestrator._file_checkpoint_operations
        active_chats = self._chat_orchestrator._chat_entry_operations
        compaction_state = self._chat_orchestrator._compaction_tasks.get(session_id)
        if session_id in active_files:
            raise RuntimeError(f"Session '{session_id}' is restoring a checkpoint")
        if session_id in active_chats:
            raise RuntimeError(f"Session '{session_id}' is already running")
        if compaction_state is not None and not compaction_state.task.done():
            raise RuntimeError(f"Session '{session_id}' is being compacted")
        active_chats.add(session_id)
        try:
            yield
        finally:
            active_chats.discard(session_id)

    async def _resnapshot_current_tip(
        self, session_id: str, tip: str | None
    ) -> None:
        """Re-capture skill_data/ under the current tip after a files-only restore.

        Files-only restore changes the on-disk files without moving the
        conversation tip, so the tip's existing (write-once) manifest goes stale.
        Overwrite it so continuing from this tip — and any later rewind back to
        it — reflects the files the user actually continued from.
        """
        if not self._file_checkpoints_active(session_id):
            return
        try:
            snapshot_store = self._file_snapshot_store(session_id)
            skill_data_dir = self._skill_data_dir(session_id)

            def _resnapshot() -> None:
                history_store = self._session_manager.history_store(session_id)
                snapshot_store.snapshot(
                    skill_data_dir,
                    tip or ROOT_SNAPSHOT_KEY,
                    overwrite=True,
                    base_keys=[
                        *history_store.ancestor_chain_ids(tip),
                        ROOT_SNAPSHOT_KEY,
                    ],
                )

            await run_sync_cancellation_safe(_resnapshot)
        except Exception:
            logger.warning(
                "resnapshot after code restore failed session=%s",
                session_id,
                exc_info=True,
            )

    async def _restore_skill_files(self, session_id: str, target: str | None) -> bool:
        """Reconcile skill_data/ to the nearest snapshot at/above ``target``.

        Returns whether files were restored (False when the feature is inactive
        or no snapshot exists for the target chain). Errors propagate: this is
        an explicit, user-initiated restore, so a corrupt snapshot must surface
        rather than report false success. Emits ``workspace:changed`` so the
        frontend file panels refetch.
        """
        if not self._file_checkpoints_active(session_id):
            return False
        snapshot_store = self._file_snapshot_store(session_id)
        skill_data_dir = self._skill_data_dir(session_id)

        def _restore() -> bool:
            store = self._session_manager.history_store(session_id)
            keys = [*store.ancestor_chain_ids(target), ROOT_SNAPSHOT_KEY]
            return snapshot_store.restore(skill_data_dir, keys)

        restored = await run_sync_cancellation_safe(_restore)
        if restored:
            emit(
                self._event_handler_for_session(session_id),
                "workspace:changed",
                session_id,
                loop_name="root",
            )
        return restored
