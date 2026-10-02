"""Recover the existing analytics sandbox identity on any server worker."""

from __future__ import annotations

import asyncio
import json
import shutil
from pathlib import Path
from typing import Any

from ..container_paths import container_workspace_path


def temporary_workspace(manager: Any, session_id: str, session: Any) -> Path | None:
    if not session_id.startswith("ops-analytics-") or not getattr(session, "is_headless", False):
        return None
    root = Path(getattr(session, "workspace_path", None) or "")
    if root.name != session_id or root.parent.name != ".operations-analytics":
        return None
    # This descriptor is written by the analytics owner before submitting a run.
    # Prefixes alone must not move an ordinary session into a temporary sandbox.
    try:
        descriptor = json.loads(
            (manager.blade_meta_dir(session_id) / "headless-validator.json").read_text(encoding="utf-8")
        )
        expected = {"type": "operations_analytics", "params": {
            "output_dir": str(root), "container_dir": container_workspace_path(session_id),
        }}
        if not root.is_absolute() or root.resolve() != root or descriptor != expected:
            raise ValueError("analytics workspace identity mismatch")
    except (OSError, ValueError) as error:
        raise RuntimeError("运营分析临时工作区配置无效") from error
    return root


async def stop_temporary_provider(provider: Any) -> None:
    """Keep batch identity/files when Docker's best-effort stop leaves a container."""
    await provider.stop()
    # Docker stop deliberately swallows removal errors for ordinary sessions.
    # Analytics deletion must instead remain retryable before metadata is lost.
    if getattr(provider, "_containers", None):
        raise RuntimeError("运营分析临时容器尚未清理，保留会话等待重试")


async def prepare_session_delete(engine: Any, session_id: str, session: Any) -> None:
    """Called under the existing Go delete writer, before metadata disappears."""
    root = await asyncio.to_thread(temporary_workspace, engine.session_manager, session_id, session)
    if root is None:
        return
    provider = await asyncio.to_thread(engine.create_temporary_sandbox_provider, root, session_id)
    await stop_temporary_provider(provider)
    # No ignored filesystem errors: metadata and the validator must survive a
    # failed removal so a later guarded delete can retry the same identity.
    def remove_output() -> None:
        if root.exists():
            shutil.rmtree(root)
    await asyncio.to_thread(remove_output)
    engine._execution_runtime.clear_sandbox_provider(session_id)
