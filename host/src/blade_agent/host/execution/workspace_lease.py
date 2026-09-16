from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from pathlib import Path
from typing import AsyncIterator


class MovableWorkspaceLease:
    """A foreground lease that can follow a top-level workspace change."""

    def __init__(
        self,
        registry: WorkspaceLeaseRegistry,
        workspace: Path,
        runtime_binding: str,
    ) -> None:
        self._registry = registry
        self._key = registry.key(workspace, runtime_binding=runtime_binding)
        self._lock: asyncio.Lock | None = None

    async def acquire(self) -> None:
        lock = self._registry.lock_for_key(self._key)
        await lock.acquire()
        self._lock = lock

    async def move(
        self,
        workspace: Path,
        *,
        runtime_binding: str,
    ) -> None:
        new_key = self._registry.key(
            workspace,
            runtime_binding=runtime_binding,
        )
        if new_key == self._key:
            return
        old_lock = self._lock
        if old_lock is not None:
            old_lock.release()
            self._lock = None
        self._key = new_key
        await self.acquire()

    def release(self) -> None:
        if self._lock is not None:
            self._lock.release()
            self._lock = None


class WorkspaceLeaseRegistry:
    """Serialize foreground agent runs that share one physical Workspace."""

    def __init__(self) -> None:
        self._locks: dict[str, asyncio.Lock] = {}

    @staticmethod
    def key(workspace: Path, *, runtime_binding: str) -> str:
        return f"{runtime_binding}:{workspace.resolve()}"

    def lock_for_key(self, key: str) -> asyncio.Lock:
        return self._locks.setdefault(key, asyncio.Lock())

    @asynccontextmanager
    async def hold_movable(
        self,
        workspace: Path,
        *,
        runtime_binding: str = "sandbox",
        shared: bool = False,
    ) -> AsyncIterator[MovableWorkspaceLease | None]:
        if shared:
            yield None
            return
        lease = MovableWorkspaceLease(self, workspace, runtime_binding)
        await lease.acquire()
        try:
            yield lease
        finally:
            lease.release()

    @asynccontextmanager
    async def hold(
        self,
        workspace: Path,
        *,
        runtime_binding: str = "sandbox",
    ) -> AsyncIterator[None]:
        async with self.hold_movable(
            workspace,
            runtime_binding=runtime_binding,
        ):
            yield

    @asynccontextmanager
    async def try_hold(
        self,
        workspace: Path,
        *,
        runtime_binding: str = "sandbox",
    ) -> AsyncIterator[bool]:
        """Acquire the normal workspace lease without waiting on an active owner."""
        key = self.key(workspace, runtime_binding=runtime_binding)
        lock = self.lock_for_key(key)
        if lock.locked():
            yield False
            return
        await lock.acquire()
        try:
            yield True
        finally:
            lock.release()
