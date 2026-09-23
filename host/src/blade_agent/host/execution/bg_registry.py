"""Session-scoped cache and stop protocol over the background control files.

`BgStore` owns the files, `bg_state` owns the derivation, `ContainerBudget`
owns the bounds. What is left here is the part that genuinely needs memory:

* fixing a terminal verdict so a later container loss cannot un-finish a task
* one poll loop that notices completions
* the stop protocol, which must confirm before it reports success

Two rules are load-bearing and easy to break:

1. A terminal state is persisted before it is announced, and announced exactly
   once. Announcing first would let a restart announce it again.
2. `starting` is a distinct state, not "not running". A task whose wrapper has
   not published its pgid yet cannot be declared stopped — the detached wrapper
   may be about to start.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .bg_budget import (
    DEFAULT_MAX_CONCURRENT,
    DEFAULT_TOTAL_LOG_BUDGET_BYTES,
    BackgroundLimitExceeded,
    ContainerBudget,
)
from .bg_state import (
    WAKE_STATUSES,
    BgSnapshot,
    BgStatus,
    Probe,
    StopReason,
    identity_pattern,
)
from .bg_store import BgStore

logger = logging.getLogger(__name__)


def _resolve_root(provider: Any) -> Path:
    """Background root for a provider, tolerating ones without the capability.

    Providers that do not support background execution still get a registry
    (the runtime builds one unconditionally); pointing it at a directory that
    never exists keeps every query empty instead of raising at construction.
    """
    getter = getattr(provider, "background_host_root", None)
    if callable(getter):
        try:
            return Path(getter())
        except Exception:
            logger.debug("provider background root unavailable", exc_info=True)
    return Path("/nonexistent/blade-background-root")

POLL_INTERVAL_SECONDS = 1.0
#: Identity probes cost a `docker exec`; the file poll is what actually detects
#: completion, so probes run far less often.
IDENTITY_PROBE_INTERVAL_SECONDS = 15.0
STOP_TERM_GRACE_SECONDS = 3.0
STOP_CONFIRM_TIMEOUT_SECONDS = 20.0
#: How long to wait for a starting task to publish its pgid before a stop can
#: conclude anything at all about it.
STOP_STARTING_TIMEOUT_SECONDS = 20.0
COMPLETION_WAIT_SECONDS = 5.0
DEFAULT_RETAINED_TERMINAL_TASKS = 50


@dataclass(slots=True)
class _Entry:
    task_id: str
    #: Fixed once terminal. `lost` is the sole exception: it means "we do not
    #: know", so a real result may still correct it.
    terminal: BgSnapshot | None = None
    last_probe: Probe = Probe.UNKNOWN
    last_probe_at: float = 0.0
    unknown_probes: int = 0
    announced: bool = False
    on_complete: Callable[[dict[str, Any]], None] | None = None


class BgTaskRegistry:
    def __init__(
        self,
        provider: Any,
        *,
        on_task_completed: Callable[[dict[str, Any]], None] | None = None,
        poll_interval_seconds: float = POLL_INTERVAL_SECONDS,
        identity_probe_interval_seconds: float = IDENTITY_PROBE_INTERVAL_SECONDS,
        max_concurrent: int = DEFAULT_MAX_CONCURRENT,
        total_log_budget_bytes: int = DEFAULT_TOTAL_LOG_BUDGET_BYTES,
        retained_terminal_tasks: int = DEFAULT_RETAINED_TERMINAL_TASKS,
        stop_term_grace_seconds: float = STOP_TERM_GRACE_SECONDS,
        stop_confirm_timeout_seconds: float = STOP_CONFIRM_TIMEOUT_SECONDS,
        stop_starting_timeout_seconds: float = STOP_STARTING_TIMEOUT_SECONDS,
        stop_poll_interval_seconds: float = 0.2,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._provider = provider
        self._now = clock
        self._store = BgStore(_resolve_root(provider))
        self._budget = ContainerBudget(
            self._store.root,
            max_concurrent=max_concurrent,
            total_log_budget_bytes=total_log_budget_bytes,
            clock=clock,
        )
        self._on_task_completed = on_task_completed
        self._poll_interval = poll_interval_seconds
        self._probe_interval = identity_probe_interval_seconds
        self._stop_term_grace = stop_term_grace_seconds
        self._stop_confirm_timeout = stop_confirm_timeout_seconds
        self._stop_starting_timeout = stop_starting_timeout_seconds
        self._stop_poll_interval = stop_poll_interval_seconds
        self._retained = retained_terminal_tasks
        self._entries: dict[str, _Entry] = {}
        self._completion_event = asyncio.Event()
        self._poll_task: asyncio.Task[None] | None = None
        self._closed = False

    @property
    def store(self) -> BgStore:
        return self._store

    # --- snapshots -----------------------------------------------------------

    def _known_task_ids(self) -> list[str]:
        return sorted(set(self._entries) | set(self._store.task_ids()))

    async def snapshot(self, task_id: str, *, probe: Probe | None = None) -> BgSnapshot | None:
        # Every read path lands here, so this is the one place that guarantees
        # a recovering session gets a sweep loop — including the single-task
        # detail endpoint, which reaches the registry without listing anything.
        self._ensure_poll_task()
        entry = self._entries.get(task_id)
        if entry is not None and entry.terminal is not None:
            if entry.terminal.status is not BgStatus.LOST:
                return entry.terminal
            refreshed = self._store.snapshot(task_id, Probe.MISMATCH, now=self._now())
            if refreshed is not None and refreshed.status is not BgStatus.LOST:
                entry.terminal = refreshed
                return refreshed
            return entry.terminal

        effective = probe if probe is not None else (entry.last_probe if entry else Probe.UNKNOWN)
        snapshot = self._store.snapshot(task_id, effective, now=self._now())
        if snapshot is None:
            return None
        if snapshot.is_terminal:
            self._fix_terminal(task_id, snapshot)
        return snapshot

    def _fix_terminal(self, task_id: str, snapshot: BgSnapshot) -> None:
        """Persist, then record, then announce — in that order.

        `start_failed` and `lost` are derived rather than written by the
        wrapper, so they are persisted here. Without that a restart would
        re-derive them from wall clock and could reach a different answer.
        """
        entry = self._entries.setdefault(task_id, _Entry(task_id=task_id))
        if entry.terminal is not None and entry.terminal.status is not BgStatus.LOST:
            return

        if snapshot.result is None:
            self._store.synthesize_terminal(
                task_id,
                reason=str(snapshot.failure_reason or snapshot.status),
                status=str(snapshot.status),
                now=self._now(),
            )
            refreshed = self._store.snapshot(task_id, Probe.MISMATCH, now=self._now())
            if refreshed is not None and refreshed.is_terminal:
                snapshot = refreshed

        entry.terminal = snapshot
        if entry.announced:
            return
        entry.announced = True
        self._completion_event.set()

        payload = self.public(snapshot)
        for callback in (entry.on_complete, self._on_task_completed):
            if callback is None:
                continue
            try:
                callback(dict(payload))
            except Exception:
                logger.exception("Background completion callback failed for %s", task_id)

    def public(self, snapshot: BgSnapshot) -> dict[str, Any]:
        meta = snapshot.meta
        log_path = None
        with contextlib.suppress(Exception):
            log_path = self._provider._background_logical_path(meta.id)
        ended = snapshot.result.ended_at if snapshot.result is not None else None
        started = meta.created_at
        preview = self._store.log_tail(meta.id, 5)
        return {
            "id": meta.id,
            "task_id": meta.id,
            "command": meta.command,
            "description": meta.description,
            "owner": meta.owner,
            "status": str(snapshot.status),
            "failure_reason": (
                str(snapshot.failure_reason) if snapshot.failure_reason is not None else None
            ),
            "exit_code": snapshot.exit_code,
            "started_at": started or None,
            "finished_at": ended,
            "elapsed_seconds": (
                round(max((ended or self._now()) - started, 0.0), 1) if started else None
            ),
            "log_path": log_path,
            "output_lines_count": self._store.log_line_count(meta.id),
            "output_preview": preview,
        }

    # --- queries -------------------------------------------------------------

    async def list_tasks(self) -> list[dict[str, Any]]:
        result = []
        for task_id in self._known_task_ids():
            snapshot = await self.snapshot(task_id)
            if snapshot is not None:
                result.append(self.public(snapshot))
        return result

    async def get_status(self, task_id: str) -> dict[str, Any] | None:
        snapshot = await self.snapshot(task_id)
        return None if snapshot is None else self.public(snapshot)

    def get_output(self, task_id: str, *, tail: int | None = None) -> str | None:
        """Read the log. Stateless: reading never consumes a notification."""
        if self._store.read_meta(task_id) is None:
            return None
        return self._store.read_log(task_id, tail=tail)

    async def running_count(self) -> int:
        count = 0
        for task_id in self._known_task_ids():
            snapshot = await self.snapshot(task_id)
            if snapshot is not None and not snapshot.is_terminal:
                count += 1
        return count

    async def has_running(self) -> bool:
        return await self.running_count() > 0

    async def check_admission(self, *, exclude: str | None = None) -> None:
        self._budget.check(
            live_count=await self.running_count(),
            tasks=await self.list_tasks(),
            allowance_bonus=1 if exclude else 0,
        )

    # --- delivery ------------------------------------------------------------

    def take_agent_notifications(self) -> list[dict[str, Any]]:
        """Terminal tasks the agent has not been told about yet.

        Peeking only: the caller marks a task once the notification is durably
        in the conversation. Every producer of notification content goes
        through here, which is what keeps a completion from being announced
        twice by two different paths.
        """
        self._ensure_poll_task()
        pending: list[dict[str, Any]] = []
        for task_id in self._known_task_ids():
            entry = self._entries.get(task_id)
            snapshot = entry.terminal if entry is not None else None
            if snapshot is None:
                snapshot = self._store.snapshot(task_id, Probe.UNKNOWN, now=self._now())
                if snapshot is None or not snapshot.is_terminal:
                    continue
            if self._store.is_notified(task_id):
                continue
            payload = self.public(snapshot)
            payload["notification_id"] = f"{task_id}:{snapshot.meta.run_nonce}"
            pending.append(payload)
        return pending

    def mark_notified(self, task_id: str) -> None:
        self._store.mark_notified(task_id, now=self._now())

    def unmark_notified(self, task_id: str) -> None:
        self._store.unmark_notified(task_id)

    def is_notified(self, task_id: str) -> bool:
        return self._store.is_notified(task_id)

    # --- lifecycle -----------------------------------------------------------

    def register(self, task_id: str) -> None:
        self._entries.setdefault(task_id, _Entry(task_id=task_id))
        self._ensure_poll_task()

    def watch(self, task_id: str, on_complete: Callable[[dict[str, Any]], None]) -> None:
        entry = self._entries.setdefault(task_id, _Entry(task_id=task_id))
        entry.on_complete = on_complete
        self._ensure_poll_task()

    # --- stop ----------------------------------------------------------------

    async def stop(
        self, task_id: str, *, reason: StopReason = StopReason.USER_STOP
    ) -> dict[str, Any]:
        snapshot = await self.snapshot(task_id)
        if snapshot is None:
            return {"ok": False, "message": f"任务 {task_id} 不存在", "reason": "not_found"}
        if snapshot.is_terminal:
            return {
                "ok": True,
                "message": f"任务 {task_id} 已经是 {snapshot.status}",
                "task": self.public(snapshot),
            }

        # Intent first: KILL takes the wrapper down with its child, so this file
        # is the only thing that later separates cancelled from lost.
        self._store.request_stop(task_id, reason, now=self._now())

        if snapshot.status is BgStatus.STARTING:
            # No pgid yet: nothing to signal and nothing to confirm. Declaring
            # this stopped would be a lie — the detached wrapper may still be
            # about to launch.
            if not await self._await_pgid(task_id):
                return {
                    "ok": False,
                    "message": (
                        f"任务 {task_id} 仍在启动中，尚未发布进程组，无法确认停止；"
                        "停止请求已记录，可稍后重试。"
                    ),
                    "reason": "starting",
                    "task": self.public(snapshot),
                }
            snapshot = await self.snapshot(task_id) or snapshot
            if snapshot.is_terminal:
                return {
                    "ok": True,
                    "message": f"任务 {task_id} 已停止",
                    "task": self.public(snapshot),
                }

        pgid = self._store.read_pgid(task_id)
        pattern = identity_pattern(snapshot.meta)
        probe = await self._probe_one(pgid, pattern)

        if probe is Probe.MISMATCH:
            self._synthesize(task_id, "wrapper_absent")
            final = await self.snapshot(task_id)
            return {
                "ok": True,
                "message": f"任务 {task_id} 已停止",
                "task": self.public(final) if final else None,
            }
        if probe is Probe.UNKNOWN:
            return {
                "ok": False,
                "message": f"无法确认任务 {task_id} 的进程状态（沙盒暂时不可达），未发送信号",
                "reason": "probe_unknown",
                "task": self.public(snapshot),
            }

        assert pgid is not None
        await self._signal(pgid, "TERM")
        confirmed = await self._await_stop(task_id, pgid, pattern, self._stop_term_grace)
        if not confirmed:
            await self._signal(pgid, "KILL")
            confirmed = await self._await_stop(
                task_id, pgid, pattern, self._stop_confirm_timeout
            )
        if not confirmed:
            current = await self.snapshot(task_id)
            return {
                "ok": False,
                "message": (
                    f"任务 {task_id} 停止失败：进程组 {pgid} 在超时后仍然存活。"
                    "任务保持 cancelling 状态，可稍后重试。"
                ),
                "reason": "still_running",
                "task": self.public(current) if current else None,
            }

        final = await self.snapshot(task_id)
        return {
            "ok": True,
            "message": f"任务 {task_id} 已停止",
            "task": self.public(final) if final else None,
        }

    async def _await_pgid(self, task_id: str) -> bool:
        deadline = time.monotonic() + self._stop_starting_timeout
        while True:
            if self._store.read_pgid(task_id) is not None:
                return True
            if self._store.read_result(task_id) is not None:
                return True
            if time.monotonic() >= deadline:
                return False
            await asyncio.sleep(min(self._stop_poll_interval, 0.2))

    async def _await_stop(self, task_id: str, pgid: int, pattern: str, timeout: float) -> bool:
        deadline = time.monotonic() + timeout
        while True:
            if self._store.read_result(task_id) is not None:
                await self.snapshot(task_id, probe=Probe.MISMATCH)
                return True
            if await self._probe_one(pgid, pattern) is Probe.MISMATCH:
                self._synthesize(task_id, "killed_before_result")
                return True
            if time.monotonic() >= deadline:
                return False
            await asyncio.sleep(min(self._stop_poll_interval, max(deadline - time.monotonic(), 0)))

    def _synthesize(self, task_id: str, reason: str) -> None:
        self._store.synthesize_terminal(task_id, reason=reason, now=self._now())
        snapshot = self._store.snapshot(task_id, Probe.MISMATCH, now=self._now())
        if snapshot is not None and snapshot.is_terminal:
            self._fix_terminal(task_id, snapshot)

    async def stop_all(
        self, *, reason: StopReason = StopReason.SESSION_TEARDOWN
    ) -> list[dict[str, Any]]:
        results = []
        for task_id in self._known_task_ids():
            snapshot = await self.snapshot(task_id)
            if snapshot is None or snapshot.is_terminal:
                continue
            results.append(await self.stop(task_id, reason=reason))
        return results

    async def stop_owned_by(self, owner: str) -> list[dict[str, Any]]:
        results = []
        for task_id in self._known_task_ids():
            snapshot = await self.snapshot(task_id)
            if snapshot is None or snapshot.is_terminal or snapshot.meta.owner != owner:
                continue
            results.append(await self.stop(task_id, reason=StopReason.SESSION_TEARDOWN))
        return results

    # --- probing -------------------------------------------------------------

    async def _probe_one(self, pgid: int | None, pattern: str) -> Probe:
        if pgid is None:
            return Probe.MISMATCH
        return (await self._probe_many({pgid: pattern})).get(pgid, Probe.UNKNOWN)

    async def _probe_many(self, specs: dict[int, str]) -> dict[int, Probe]:
        if not specs:
            return {}
        prober = getattr(self._provider, "probe_background_identities", None)
        if not callable(prober):
            return dict.fromkeys(specs, Probe.UNKNOWN)
        try:
            return await prober(specs)
        except Exception as exc:
            logger.warning("identity probe failed: %s", exc)
            return dict.fromkeys(specs, Probe.UNKNOWN)

    async def _signal(self, pgid: int, sig: str) -> bool:
        sender = getattr(self._provider, "signal_background_group", None)
        if not callable(sender):
            return False
        try:
            return await sender(pgid, sig=sig)
        except Exception as exc:
            logger.debug("signal %s to pgid %d failed: %s", sig, pgid, exc)
            return False

    # --- poll loop -----------------------------------------------------------

    def _ensure_poll_task(self) -> None:
        """Guarantee a sweep loop exists whenever something needs watching.

        Every query path calls this, not just task launch. After a restart the
        in-memory entries are gone, so nothing would otherwise probe the tasks
        left running in the sandbox: they would report `running` forever
        because an absent entry means an UNKNOWN probe, and UNKNOWN may never
        decide a terminal state.
        """
        if self._closed or (self._poll_task is not None and not self._poll_task.done()):
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        self._poll_task = loop.create_task(self._run_poll(), name="bg-registry-poll")

    def _has_unfinished(self) -> bool:
        """Whether any task still needs probing or still owes a notification."""
        for task_id in self._known_task_ids():
            entry = self._entries.get(task_id)
            if entry is None or entry.terminal is None:
                return True
            if entry.terminal.status in WAKE_STATUSES and not self._store.is_notified(task_id):
                return True
        return False

    async def _run_poll(self) -> None:
        while not self._closed:
            try:
                await self.sweep()
            except Exception:
                logger.exception("Background registry sweep failed")
            if not self._has_unfinished():
                # Nothing left to watch. Any later query or launch starts a
                # fresh loop, so an idle session stops costing a timer.
                return
            await asyncio.sleep(self._poll_interval)

    async def sweep(self) -> None:
        now = self._now()
        pending: dict[int, tuple[str, str]] = {}

        for task_id in self._known_task_ids():
            entry = self._entries.setdefault(task_id, _Entry(task_id=task_id))
            if entry.terminal is not None and entry.terminal.status is not BgStatus.LOST:
                continue
            snapshot = self._store.snapshot(task_id, entry.last_probe, now=now)
            if snapshot is None:
                continue
            if snapshot.is_terminal:
                self._fix_terminal(task_id, snapshot)
                continue
            retry_interval = self._probe_interval * min(2 ** entry.unknown_probes, 16)
            if now - entry.last_probe_at < retry_interval:
                continue
            pgid = self._store.read_pgid(task_id)
            if pgid is not None:
                pending[pgid] = (task_id, identity_pattern(snapshot.meta))

        if pending:
            probes = await self._probe_many({pgid: spec[1] for pgid, spec in pending.items()})
            for pgid, (task_id, _pattern) in pending.items():
                probe = probes.get(pgid, Probe.UNKNOWN)
                entry = self._entries.get(task_id)
                if entry is None or entry.terminal is not None:
                    continue
                entry.last_probe = probe
                entry.last_probe_at = now
                entry.unknown_probes = min(entry.unknown_probes + 1, 4) if probe is Probe.UNKNOWN else 0
                if probe is Probe.MISMATCH:
                    snapshot = self._store.snapshot(task_id, Probe.MISMATCH, now=now)
                    if snapshot is not None:
                        # _fix_terminal persists before announcing, so a
                        # callback that re-reads disk sees the same verdict.
                        self._fix_terminal(task_id, snapshot)

        await self._enforce_log_budget()
        self._evict_old_terminals()

    async def _enforce_log_budget(self) -> None:
        """Stop the biggest offender once the container is over its disk budget.

        Rejecting new tasks is not enough: an already-admitted `yes >` grows
        without bound. This is the only runtime bound on disk, so it has to act
        rather than just report.
        """
        live = [
            task_id
            for task_id in self._known_task_ids()
            if (entry := self._entries.get(task_id)) is None or entry.terminal is None
        ]
        offender = self._budget.over_budget_task(live)
        if offender is None:
            return
        task_id, size = offender
        logger.warning(
            "background log budget exceeded; stopping %s (%d bytes)", task_id, size
        )
        await self.stop(task_id, reason=StopReason.LOG_BUDGET)

    def _evict_old_terminals(self) -> None:
        terminal = [
            (entry.terminal.result.ended_at if entry.terminal.result else 0.0, task_id)
            for task_id, entry in self._entries.items()
            if entry.terminal is not None and self._store.is_notified(task_id)
        ]
        if len(terminal) <= self._retained:
            return
        terminal.sort()
        for _, task_id in terminal[: len(terminal) - self._retained]:
            self._entries.pop(task_id, None)
            # The in-memory entry alone is not the cap: ids are re-derived from
            # disk every sweep, so the directory has to go too.
            self._store.remove_task(task_id)

    async def wait_for_completion(self, *, timeout: float = COMPLETION_WAIT_SECONDS) -> bool:
        """Briefly wait for a completion so the agent can react in this run.

        Always bounded, and a no-op when nothing is running: an unbounded wait
        here would hold a turn open forever behind one stuck command.
        """
        if self.take_agent_notifications():
            return True
        if not await self.has_running():
            return False
        self._completion_event.clear()
        self._ensure_poll_task()
        try:
            await asyncio.wait_for(self._completion_event.wait(), timeout=timeout)
        except (TimeoutError, asyncio.TimeoutError):
            return False
        return bool(self.take_agent_notifications())

    async def aclose(self) -> None:
        self._closed = True
        task = self._poll_task
        self._poll_task = None
        if task is not None and not task.done():
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task


__all__ = [
    "COMPLETION_WAIT_SECONDS",
    "DEFAULT_MAX_CONCURRENT",
    "DEFAULT_RETAINED_TERMINAL_TASKS",
    "DEFAULT_TOTAL_LOG_BUDGET_BYTES",
    "BackgroundLimitExceeded",
    "BgStatus",
    "BgTaskRegistry",
]
