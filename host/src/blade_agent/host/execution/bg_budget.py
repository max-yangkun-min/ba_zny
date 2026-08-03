"""Resource bounds for background tasks, counted per container.

Persistent sandbox containers are named per *user*, not per session, so a
per-session allowance silently multiplies by however many sessions are open and
stops bounding anything. Counting therefore spans every background root sharing
the container.

The hard part is not the arithmetic, it is deciding what counts as "running"
for a directory belonging to a session this process has never loaded. Treating
an unverifiable directory as running is what previously let stale state consume
a user's whole allowance forever, with nothing left to clean it up.
"""

from __future__ import annotations

import logging
from collections.abc import Callable
from pathlib import Path
from typing import Any

from . import bg_state as bg
from .bg_state import Probe

logger = logging.getLogger(__name__)

DEFAULT_MAX_CONCURRENT = 8
DEFAULT_TOTAL_LOG_BUDGET_BYTES = 2 * 1024 * 1024 * 1024
#: A directory with a pgid but no result, belonging to no loaded session, can
#: only be verified by probing the sandbox. Rather than probe on every
#: admission, treat it as running for this long and as abandoned afterwards.
#: Without an upper bound these entries accumulate and permanently exhaust the
#: allowance, because nothing else reclaims them.
STALE_UNVERIFIED_SECONDS = 30 * 60.0


class BackgroundLimitExceeded(RuntimeError):
    """A new task would exceed a platform budget.

    Carries the current task list: the platform owns the bound, the agent
    decides which of its own tasks to stop.
    """

    def __init__(self, message: str, tasks: list[dict[str, Any]]) -> None:
        super().__init__(message)
        self.tasks = tasks


class ContainerBudget:
    """Count live tasks and log bytes across one container's background roots."""

    def __init__(
        self,
        own_root: Path,
        *,
        max_concurrent: int = DEFAULT_MAX_CONCURRENT,
        total_log_budget_bytes: int = DEFAULT_TOTAL_LOG_BUDGET_BYTES,
        stale_unverified_seconds: float = STALE_UNVERIFIED_SECONDS,
        clock: Callable[[], float],
    ) -> None:
        self._own_root = Path(own_root)
        self._max_concurrent = max_concurrent
        self._total_log_budget = total_log_budget_bytes
        self._stale_after = stale_unverified_seconds
        self._now = clock

    def roots(self) -> list[Path]:
        """Background roots sharing this container.

        Layout is `<runtime>/<session_id>/bg_logs`. Anything else (the
        non-persistent sandbox layout) gets no sibling discovery rather than a
        guess.
        """
        root = self._own_root
        if root.name != "bg_logs":
            return [root]
        try:
            siblings = [
                candidate / "bg_logs"
                for candidate in root.parent.parent.iterdir()
                if (candidate / "bg_logs").is_dir()
            ]
        except OSError:
            return [root]
        return siblings or [root]

    def running_count(self, *, live_count: int) -> int:
        """Tasks occupying a slot right now.

        ``live_count`` is the caller's own verified count; only *other* roots
        are inferred from disk, and only within the staleness window.
        """
        other = 0
        own = self._own_root.resolve() if self._own_root.exists() else self._own_root
        now = self._now()
        for root in self.roots():
            try:
                if root.resolve() == own:
                    continue
            except OSError:
                continue
            other += self._unverified_running(root, now=now)
        return live_count + other

    def _unverified_running(self, root: Path, *, now: float) -> int:
        count = 0
        if not root.is_dir():
            return 0
        try:
            entries = list(root.iterdir())
        except OSError:
            return 0
        for task_dir in entries:
            if not task_dir.is_dir() or task_dir.name.startswith("."):
                continue
            meta = bg.read_meta(task_dir)
            if meta is None:
                continue
            snapshot = bg.derive_status(task_dir, meta=meta, probe=Probe.UNKNOWN, now=now)
            if snapshot.is_terminal:
                continue
            # We cannot probe another session's container state from here, so
            # age is the only available evidence. Past the window we stop
            # charging for it; otherwise abandoned directories would hold the
            # allowance forever.
            if now - meta.created_at > self._stale_after:
                logger.debug(
                    "ignoring stale unverified background task %s for budget", task_dir
                )
                continue
            count += 1
        return count

    def over_budget_task(self, own_task_ids: list[str]) -> tuple[str, int] | None:
        """The largest log among our own tasks, when the container is over budget.

        Admission control alone cannot bound disk: a command that was admitted
        while there was room can keep writing forever. Enforcement therefore has
        to happen while tasks run, and it can only act on tasks this session
        owns — another session's process is not ours to signal.
        """
        if self._total_log_budget <= 0:
            return None
        if self.total_log_bytes() < self._total_log_budget:
            return None
        worst: tuple[str, int] | None = None
        for task_id in own_task_ids:
            try:
                size = (self._own_root / task_id / bg.LOG_FILE).stat().st_size
            except (FileNotFoundError, NotADirectoryError, OSError):
                continue
            if worst is None or size > worst[1]:
                worst = (task_id, size)
        return worst

    def total_log_bytes(self) -> int:
        total = 0
        for root in self.roots():
            if not root.is_dir():
                continue
            try:
                entries = list(root.iterdir())
            except OSError:
                continue
            for task_dir in entries:
                try:
                    total += (task_dir / bg.LOG_FILE).stat().st_size
                except (FileNotFoundError, NotADirectoryError, OSError):
                    continue
        return total

    def check(
        self,
        *,
        live_count: int,
        tasks: list[dict[str, Any]],
        allowance_bonus: int = 0,
    ) -> None:
        """Raise if admitting one more task would break a bound.

        ``allowance_bonus`` covers the post-launch re-check, where the task
        being admitted already has a control directory and would otherwise be
        counted against its own admission.
        """
        running = self.running_count(live_count=live_count)
        if running >= self._max_concurrent + allowance_bonus:
            raise BackgroundLimitExceeded(
                f"后台任务并发已达上限（{self._max_concurrent} 个）。"
                "请先停止一个不再需要的任务，再启动新任务。",
                tasks,
            )
        if self._total_log_budget > 0 and self.total_log_bytes() >= self._total_log_budget:
            raise BackgroundLimitExceeded(
                f"后台任务日志总量已达上限（{self._total_log_budget // (1024 * 1024)} MB）。"
                "请先停止并清理占用最大的任务。",
                tasks,
            )


__all__ = [
    "DEFAULT_MAX_CONCURRENT",
    "DEFAULT_TOTAL_LOG_BUDGET_BYTES",
    "STALE_UNVERIFIED_SECONDS",
    "BackgroundLimitExceeded",
    "ContainerBudget",
]
