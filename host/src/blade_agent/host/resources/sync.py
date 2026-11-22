"""账号同步:Hub 上"已安装" ⇄ 会话资源仓,一次幂等对账(设计 §3.2/§3.3)。

- 每会话一个后台任务;去抖;失败指数退避;Hub 失败 = 本轮什么都不动(保留 last-good)
- 期望集合 vs 实际集合整体对账:删多余(仅 source=account)、装缺的、digest 变的重装
- 总量上限作用于已安装总集合,不是单轮切片
- 永远不在用户等待路径上:``ensure()`` 立即返回
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field

from .hub import HubClient, HubError, InstalledItem
from .limits import LIMITS
from .store import ResourceStore
from ..session_skill_mutation import SessionSkillMutationLockError

logger = logging.getLogger(__name__)

@dataclass
class _SessionSync:
    task: asyncio.Task | None = None
    io: asyncio.Future | None = None
    failures: int = 0
    next_allowed: float = 0.0
    pending: bool = False
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    store_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    cancelled: bool = False


class AccountSync:
    def __init__(
        self,
        store_for: Callable[[str], ResourceStore],
        token_for: Callable[[str], Awaitable[str | None]],
        *,
        client_factory: Callable[[str], HubClient] = HubClient,
        on_snapshot: Callable[[str, list[InstalledItem], HubClient], Awaitable[None]] | None = None,
    ) -> None:
        self._store_for = store_for
        self._token_for = token_for
        self._client_factory = client_factory
        self._on_snapshot = on_snapshot
        self._sessions: dict[str, _SessionSync] = {}
        self._blocked: set[str] = set()

    def state(self, session_id: str) -> _SessionSync:
        return self._sessions.setdefault(session_id, _SessionSync())

    def version(self, _session_id: str) -> int:
        # The public plugin response still carries this field. Go owns Hook revisions.
        return 0

    def ensure(self, session_id: str) -> None:
        """触发一次后台同步(去抖 + 退避);立即返回。"""
        if session_id in self._blocked:
            return
        st = self.state(session_id)
        now = time.monotonic()
        if st.task is not None and not st.task.done():
            st.pending = True
            return
        if now < st.next_allowed:
            return
        st.task = asyncio.create_task(self._run_guarded(session_id), name=f"account-sync:{session_id}")

    def block(self, session_id: str) -> None:
        self._blocked.add(session_id)

    def unblock(self, session_id: str) -> None:
        self._blocked.discard(session_id)

    def resume(self, session_id: str) -> None:
        """Resume after cancellation has drained and session deletion rolls back."""
        st = self._sessions.get(session_id)
        if st is not None:
            if (st.task is not None and not st.task.done()) or (st.io is not None and not st.io.done()):
                raise RuntimeError("资源任务收尾完成后才能恢复会话")
            st.cancelled = False
        self.unblock(session_id)

    async def run_now(self, session_id: str) -> bool:
        """同步一次并等待(仅供显式刷新/测试)。返回是否成功。

        必须像 ``ensure()`` 一样把这轮对账登记到 ``st.task`` 上——否则 ``cancel()``
        找不到它,已经从 ``_sessions`` 摘掉条目也拦不住这轮还在跑,后面若又发起一轮同
        步会用一把新锁,与这轮孤儿协程并发写同一个 store。
        """
        if session_id in self._blocked:
            return False
        st = self.state(session_id)
        if st.task is None or st.task.done():
            st.task = asyncio.create_task(
                self._run_guarded(session_id, force=True), name=f"account-sync:{session_id}"
            )
        return await asyncio.shield(st.task)

    async def cancel(self, session_id: str) -> None:
        st = self._sessions.get(session_id)
        if st is None:
            return
        st.cancelled = True
        if st.task and not st.task.done():
            st.task.cancel()
            try:
                await st.task
            except (asyncio.CancelledError, Exception):
                pass
        if st.io is not None and not st.io.done():
            try:
                await asyncio.shield(st.io)
            except Exception:  # noqa: BLE001 — 只等结束,结果不重要
                pass

    def forget(self, session_id: str) -> None:
        self._sessions.pop(session_id, None)

    async def _store_io(self, st: _SessionSync, fn, /, *args):
        """线程级 store 读写统一入口:登记到 st.io,供 cancel() 等待收尾。

        st.io 只在 future 真正完成时清(done_callback),不能放 finally——协程被
        cancel 时 finally 会在线程还在跑的时候就把 st.io 清掉,cancel() 无从等待;
        await 套 shield,协程取消不传染给线程 future。
        """
        async with st.store_lock:
            if st.cancelled:
                raise asyncio.CancelledError
            fut = asyncio.ensure_future(asyncio.to_thread(fn, *args))
            st.io = fut
            fut.add_done_callback(lambda f: setattr(st, "io", None) if st.io is f else None)
            return await asyncio.shield(fut)

    async def _run_guarded(self, session_id: str, *, force: bool = False) -> bool:
        st = self.state(session_id)
        async with st.lock:
            ok = await self._reconcile(session_id, st)
            now = time.monotonic()
            if ok:
                st.failures = 0
                st.next_allowed = now + LIMITS.sync_debounce_seconds
            else:
                st.failures += 1
                st.next_allowed = now + min(LIMITS.sync_backoff_max_seconds, 2.0 ** st.failures)
        if st.pending and not force:
            if time.monotonic() >= st.next_allowed:
                st.pending = False
                st.task = asyncio.create_task(self._run_guarded(session_id), name=f"account-sync:{session_id}")
            else:
                st.pending = False
                loop = asyncio.get_running_loop()
                delay = max(0.0, st.next_allowed - time.monotonic())
                loop.call_later(delay, self.ensure, session_id)
        return ok

    async def _reconcile(self, session_id: str, st: _SessionSync) -> bool:
        store = await self._store_io(st, self._store_for, session_id)
        await self._store_io(st, store.cleanup_stray)
        token = await self._token_for(session_id)
        if not token:
            return False
        try:
            client = self._client_factory(token)
            expected = await client.installed()
        except (HubError, OSError, ValueError) as exc:
            logger.warning("账号资源同步跳过(Hub 不可达): session=%s %s", session_id, exc)
            return False

        plugins: dict[str, InstalledItem] = {}
        for item in expected:
            if item.kind == "plugins" and len(plugins) < LIMITS.account_resources_per_kind:
                plugins[item.name] = item
        if self._on_snapshot is not None:
            try:
                await self._on_snapshot(session_id, list(plugins.values()), client)
            except (HubError, OSError, ValueError, SessionSkillMutationLockError):
                logger.warning("插件安装授权同步失败，下轮重试：session=%s", session_id)
                return False
        return True
