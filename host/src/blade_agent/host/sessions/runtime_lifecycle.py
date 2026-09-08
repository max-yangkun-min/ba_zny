"""Close the existing daemon binding before deleting its session record."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
import logging

from .runtime_index import RuntimeLifecycleError, SessionRuntime, SessionRuntimeIndex, is_daemon_backed

logger = logging.getLogger(__name__)
Fence = Callable[[SessionRuntime, str], Awaitable[None]]
AfterRestore = Callable[[SessionRuntime], Awaitable[None]]


class RuntimeLifecycle:
    def __init__(
        self,
        index: SessionRuntimeIndex,
        fence: Fence,
        *,
        after_restore: AfterRestore | None = None,
    ) -> None:
        self.index = index
        self._fence = fence
        self._after_restore = after_restore

    async def close(self, session_id: str) -> SessionRuntime | None:
        binding = await asyncio.to_thread(self.index.get_including_closed, session_id)
        if binding is None or not is_daemon_backed(binding.runtime_type):
            return None
        if binding.runtime_state == "deleted":
            return binding
        closing = await asyncio.to_thread(self.index.begin_close, session_id)
        if closing is None or closing.runtime_state != "closing":
            raise RuntimeLifecycleError("会话运行状态已变化，请重试")
        try:
            await self._fence(closing, "close")
        except BaseException:
            # A failed ACK is not evidence that the old epoch is still open.
            # Restoration always uses a new epoch and leaves files in place.
            await self.restore(closing)
            raise
        return closing

    async def restore(self, binding: SessionRuntime) -> bool:
        restored = await asyncio.to_thread(self.index.restore_active, binding.session_id, binding.runtime_generation)
        if restored is None:
            # Includes a committed deletion: never reopen it after an ambiguous
            # commit failure or after another worker completed the deletion.
            return False
        if self._after_restore is not None:
            # The CAS has won this generation. A stale restore must never
            # invalidate a native turn already running in a newer epoch.
            await self._after_restore(binding)
        await self._fence(restored, "open")
        return True

    async def cleanup(self, binding: SessionRuntime) -> bool:
        current = await asyncio.to_thread(self.index.get_including_closed, binding.session_id)
        if current is None:
            return True
        if current.runtime_state != "deleted" or current.runtime_generation != binding.runtime_generation:
            return False
        try:
            await self._fence(current, "cleanup")
            return await asyncio.to_thread(self.index.finish_cleanup, current.session_id, current.runtime_generation)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.warning("会话已删除，daemon 资产清理待重试: %s", current.session_id, exc_info=True)
            return False

    async def cleanup_pending(self) -> None:
        for binding in await asyncio.to_thread(self.index.pending_cleanup):
            await self.cleanup(binding)
