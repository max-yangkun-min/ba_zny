"""Compatibility surface for user computer lifecycle and session history."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from .sandbox.models import ResetResult, RestartResult, UpgradeResult
from .sandbox.port_lifecycle_lock import user_port_lifecycle_lock


class EngineComputerMixin:
    @asynccontextmanager
    async def _home_mount_reset_guard(self, user_id: str):
        """Serialize BSS reset against HOME-volume registration across workers."""
        guard = self._home_mount_guard(user_id)
        await asyncio.to_thread(guard.__enter__)
        try:
            yield
        finally:
            await asyncio.to_thread(guard.__exit__, None, None, None)

    def _user_session_history_paths(self, user_id: str) -> list[tuple[str, Path]]:
        """Return history paths for isolated, disposable operations jobs."""
        return [
            (
                session.id,
                self._session_manager.history_dir(session.id) / "session.jsonl",
            )
            for session in self._session_manager.index.list_all(user_id=user_id)
        ]

    async def cleanup_legacy_sandbox_containers(self) -> int:
        """User container adoption and cleanup are owned by BSS."""
        return 0

    async def reap_sandbox_orphans(
        self,
        *,
        on_reap: Callable[[str], int | None | Awaitable[int | None]] | None = None,
        release_port_block: Callable[[str], int] | None = None,
    ) -> None:
        """Keep the legacy hook callable; BSS performs persistent container reaping."""
        return None

    async def reset_user_computer(
        self,
        user_id: str,
        *,
        release_port_block: Callable[[str], int] | None = None,
    ) -> ResetResult:
        return ResetResult(
            success=False,
            error_msg="请在 Blade OS 的沙盒管理中重置云电脑",
        )

    async def _delete_anonymous_computer_owned(self, user_id: str) -> None:
        """Delete the anonymous user's sandbox through BSS, the Docker owner."""
        user_home = await self.ensure_user_home_async(user_id)
        provider = await asyncio.to_thread(
            self._build_user_sandbox_provider,
            user_id,
            root=user_home,
            user_home=user_home,
        )
        try:
            async with (
                user_port_lifecycle_lock(self._workspace, user_id),
                self._home_mount_reset_guard(user_id),
            ):
                if not await provider.reset(confirmed=True):
                    raise RuntimeError("BSS 未能清理匿名用户云电脑")
                await asyncio.to_thread(
                    self._home_volume_marker(user_id).unlink, missing_ok=True
                )
                await asyncio.to_thread(
                    self._session_manager.purge_persistent_user_workspace, user_id
                )
                releaser = getattr(self, "_sandbox_port_releaser", None)
                if releaser is not None:
                    await asyncio.to_thread(releaser, user_id)
        finally:
            await provider.disconnect()

    async def restart_user_sandbox(self, user_id: str) -> RestartResult:
        """BA does not control cloud-computer lifecycle; Blade OS calls BSS."""
        return RestartResult(
            success=False,
            error_msg="请在 Blade OS 的沙盒管理中重启云电脑",
        )

    async def upgrade_user_computer(self, user_id: str) -> UpgradeResult:
        return UpgradeResult(
            success=False,
            error_msg="请在 Blade OS 的沙盒管理中升级云电脑",
        )

    async def get_computer_upgrade_status(self, user_id: str) -> dict[str, Any]:
        return {
            "upgrade_available": False,
            "reason": "managed_in_os",
            "current_version": None,
            "target_version": None,
        }
