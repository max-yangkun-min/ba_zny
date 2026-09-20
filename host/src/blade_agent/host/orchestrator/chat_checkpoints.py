"""Skill-editor checkpoint integration for chat orchestration."""

from __future__ import annotations

import asyncio

import logging
from pathlib import Path
from typing import Any

from .._async_io import run_sync_cancellation_safe
from ..checkpoints import (
    ROOT_SNAPSHOT_KEY,
    SKILL_EDITOR_SOLUTION_ID,
    FileSnapshotStore,
    is_file_checkpoints_enabled,
)

logger = logging.getLogger(__name__)


async def maybe_snapshot_skill_files(
    *,
    session_manager: Any,
    session_id: str,
    session_info: Any,
    user_workspace: Path,
    key: str | None,
    history_store: Any = None,
) -> None:
    """Best-effort snapshot of skill_data/ for skill-editor sessions.

    ``key`` is the conversation tip the files sit on. A leaf can be overwritten
    to capture manual edits between turns; historical branch points stay
    write-once. Failures are logged because checkpointing must not break chat.
    """

    if not is_file_checkpoints_enabled():
        return
    if getattr(session_info, "solution_id", None) != SKILL_EDITOR_SOLUTION_ID:
        return
    try:
        if history_store is None:
            history_store = await asyncio.to_thread(session_manager.history_store, session_id)
        store = FileSnapshotStore(
            session_manager.blade_meta_dir(session_id) / "file-snapshots"
        )
        snapshot_key = key or ROOT_SNAPSHOT_KEY

        def _snapshot() -> None:
            store.snapshot(
                user_workspace / "skill_data",
                snapshot_key,
                overwrite=not history_store.has_children(key),
                base_keys=[
                    *history_store.ancestor_chain_ids(key),
                    ROOT_SNAPSHOT_KEY,
                ],
            )

        await run_sync_cancellation_safe(_snapshot)
    except Exception:
        logger.warning(
            "skill file snapshot failed (non-fatal) session=%s",
            session_id,
            exc_info=True,
        )
