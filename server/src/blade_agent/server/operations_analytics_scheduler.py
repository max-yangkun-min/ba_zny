"""Nightly operations-analytics batch scheduler.

The runner is deliberately injected: creating the analysis sandbox belongs to the
following issue. This module owns one trigger path and its durable lease.
"""

from __future__ import annotations

import asyncio
import inspect
import logging
import socket
from collections.abc import Awaitable, Callable
from datetime import datetime, timedelta, timezone

from blade_agent.host.operations_analytics import OperationsAnalyticsStore
from blade_agent.host._async_io import run_sync_cancellation_safe

logger = logging.getLogger(__name__)
TICK_SECONDS = 60.0
NEW_SESSION_GRACE = timedelta(minutes=5)


def _now() -> datetime:
    return datetime.now(timezone.utc)


class OperationsAnalyticsScheduler:
    def __init__(
        self,
        store: OperationsAnalyticsStore,
        *,
        owner: str | None = None,
        runner: Callable[[str, str], Awaitable[None] | None] | None = None,
        session_selector: Callable[..., list[str]] | None = None,
        analyst_user_id_resolver: Callable[[str], str | None] | None = None,
        ba_version: str | None = None,
        sandbox_version: str | None = None,
        tick_seconds: float = TICK_SECONDS,
    ) -> None:
        self.store = store
        self.owner = owner or f"{socket.gethostname()}:{id(self)}"
        self.runner = runner
        self.session_selector = session_selector
        self.analyst_user_id_resolver = analyst_user_id_resolver
        self.ba_version = ba_version
        self.sandbox_version = sandbox_version
        self.tick_seconds = tick_seconds
        self._stop = asyncio.Event()
        self._tasks: set[asyncio.Task[None]] = set()
        self._analyst_user_ids: dict[str, str] = {}

    async def trigger(
        self,
        trigger_type: str = "manual",
        *,
        now: datetime | None = None,
        actor_user_id: str | None = None,
        analysis_start: datetime | None = None,
        analysis_end: datetime | None = None,
    ) -> str | None:
        batch = None
        def acquire() -> None:
            nonlocal batch
            batch = self.store.acquire_batch(
                trigger_type, self.owner, now=now,
                ba_version=self.ba_version, sandbox_version=self.sandbox_version,
                analysis_start=analysis_start, analysis_end=analysis_end,
            )
        try:
            await run_sync_cancellation_safe(acquire)
        except asyncio.CancelledError:
            # No runner task exists yet. Wait for acquisition before releasing
            # exactly its never-submitted lease, including repeated cancellation.
            if batch is not None:
                await run_sync_cancellation_safe(
                    self.store.release_lease, str(batch.id), self.owner,
                    status="interrupted", error="scheduler stopped",
                )
            raise
        if batch is None:
            return None
        batch_id = str(batch.id)
        analyst_user_id = actor_user_id
        if analyst_user_id is None and self.analyst_user_id_resolver is not None:
            analyst_user_id = self.analyst_user_id_resolver(trigger_type)
        if analyst_user_id is not None or self.analyst_user_id_resolver is not None:
            # Preserve an explicit empty value so the runner can fail closed
            # instead of accidentally using the lease owner as a user id.
            self._analyst_user_ids[batch_id] = analyst_user_id or ""
        # Daily selection is based on the previous successful batch's start,
        # then applies the five-minute stability window. Manual runs pass None.
        since = None
        if trigger_type == "daily":
            prior = self.store.latest_successful_batch()
            if prior is not None:
                since = datetime.fromisoformat(str(prior.started_at))
        if self.session_selector is not None:
            try:
                try:
                    selected = self.session_selector(trigger_type, since, analysis_start, analysis_end)
                except TypeError:
                    selected = self.session_selector(trigger_type, since)
                self.store.set_session_count(batch_id, len(selected))
            except Exception:
                logger.exception("operations analytics session selection failed")
        else:
            self.store.set_session_count(
                batch_id,
                len(self.store.select_session_ids(trigger_type=trigger_type, since=since, now=now, start=analysis_start, end=analysis_end)),
            )
        task = asyncio.create_task(self._run_batch(batch_id), name=f"ops-analytics:{batch_id}")
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return batch_id

    async def _run_batch(self, batch_id: str) -> None:
        parent = asyncio.current_task()
        heartbeat = asyncio.create_task(self._heartbeat_loop(batch_id, parent), name=f"ops-analytics-heartbeat:{batch_id}")
        try:
            if self.runner is not None:
                # The runner's second argument is the authenticated identity
                # for the analyst session, not the scheduler lease owner.
                result = self.runner(batch_id, self._analyst_user_ids.get(batch_id, self.owner))
                if inspect.isawaitable(result):
                    await result
                await asyncio.to_thread(self.store.release_lease, batch_id, self.owner, status="completed")
            else:
                await asyncio.to_thread(self.store.release_lease, batch_id, self.owner, status="failed", error="分析执行器尚未接入")
        except asyncio.CancelledError:
            await asyncio.to_thread(self.store.release_lease, batch_id, self.owner, status="interrupted", error="scheduler stopped")
            raise
        except Exception as exc:
            logger.exception("operations analytics batch failed: %s", batch_id)
            await asyncio.to_thread(self.store.release_lease, batch_id, self.owner, status="failed", error=str(exc))
        finally:
            self._analyst_user_ids.pop(batch_id, None)
            heartbeat.cancel()
            await asyncio.gather(heartbeat, return_exceptions=True)

    async def _heartbeat_loop(self, batch_id: str, parent: asyncio.Task[None] | None) -> None:
        interval = max(1.0, self.store.lease_seconds / 3)
        while True:
            await asyncio.sleep(interval)
            if not await asyncio.to_thread(self.store.heartbeat, batch_id, self.owner):
                logger.warning("lost operations analytics lease: %s", batch_id)
                if parent is not None:
                    parent.cancel()
                return

    def stop(self) -> None:
        self._stop.set()

    async def run(self) -> None:
        # Only this process's owner is eligible for recovery. Other instances'
        # leases remain untouched and can continue or expire naturally.
        await asyncio.to_thread(self.store.recover_owner, self.owner)
        while not self._stop.is_set():
            try:
                await self.tick()
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("operations analytics tick failed")
            try:
                await asyncio.wait_for(self._stop.wait(), timeout=self.tick_seconds)
            except TimeoutError:
                pass

    async def tick(self, now: datetime | None = None) -> None:
        current = now or _now()
        settings = self.store.load_settings()
        if not bool(getattr(settings, "auto_enabled", False)):
            return
        run_at_utc = str(settings.run_at_utc)
        try:
            hour, minute = (int(part) for part in run_at_utc.split(":", 1))
        except (ValueError, TypeError):
            logger.warning("invalid operations analytics UTC time: %s", run_at_utc)
            return
        if current.hour != hour or current.minute != minute:
            return
        # A once-per-minute tick should not launch twice in the same minute.
        prior = self.store.latest_successful_batch()
        if prior is not None and str(prior.started_at)[:16] == current.strftime("%Y-%m-%dT%H:%M"):
            return
        await self.trigger("daily", now=current)

    async def shutdown(self) -> None:
        self.stop()
        for task in list(self._tasks):
            task.cancel()
        if self._tasks:
            await asyncio.gather(*self._tasks, return_exceptions=True)
