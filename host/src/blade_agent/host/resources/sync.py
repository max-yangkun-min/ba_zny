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
from .store import KINDS, PackageError, ResourceStore
from ..session_skill_mutation import SessionSkillMutationLockError

logger = logging.getLogger(__name__)

Materialized = Callable[[str, str, str, str], Awaitable[None]]


@dataclass
class _SessionSync:
    task: asyncio.Task | None = None
    io: asyncio.Future | None = None
    dirty_notify: dict[tuple[str, str], str] = field(default_factory=dict)
    last_run: float = 0.0
    failures: int = 0
    next_allowed: float = 0.0
    pending: bool = False
    version: int = 0
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    store_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    cancelled: bool = False


class AccountSync:
    def __init__(
        self,
        store_for: Callable[[str], ResourceStore],
        token_for: Callable[[str], Awaitable[str | None]],
        *,
        on_change: Materialized | None = None,
        client_factory: Callable[[str], HubClient] = HubClient,
        on_snapshot: Callable[[str, list[InstalledItem], HubClient], Awaitable[None]] | None = None,
    ) -> None:
        self._store_for = store_for
        self._token_for = token_for
        self._on_change = on_change
        self._client_factory = client_factory
        self._on_snapshot = on_snapshot
        self._sessions: dict[str, _SessionSync] = {}
        self._blocked: set[str] = set()

    def state(self, session_id: str) -> _SessionSync:
        return self._sessions.setdefault(session_id, _SessionSync())

    def version(self, session_id: str) -> int:
        return self.state(session_id).version

    async def initialized(self, session_id: str) -> bool:
        if self.state(session_id).last_run != 0.0:
            return True
        def read() -> bool:
            return (self._store_for(session_id).root / ".sync-initialized").is_file()
        return await self._store_io(self.state(session_id), read)

    def _mark_initialized(self, session_id: str) -> None:
        root = self._store_for(session_id).root
        root.mkdir(parents=True, exist_ok=True)
        (root / ".sync-initialized").touch()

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
            st.last_run = now
            if ok:
                await self._store_io(st, self._mark_initialized, session_id)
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
        for (k, n), action in list(st.dirty_notify.items()):
            cur = store.get(k, n)
            if action == "session-reconciled" or (action in {"removed", "deactivated"} and cur is None) or (action in {"installed", "installed-new", "activated", "deactivated"} and cur is not None):
                await self._notify(session_id, k, n, action, st)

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

        changed = False
        by_kind: dict[str, dict[str, InstalledItem]] = {k: {} for k in KINDS}
        for item in expected:
            if item.kind in by_kind and len(by_kind[item.kind]) < LIMITS.account_resources_per_kind:
                by_kind[item.kind][item.name] = item

        snapshot_ok = True
        if self._on_snapshot is not None:
            try:
                await self._on_snapshot(session_id, list(by_kind["plugins"].values()), client)
            except (HubError, OSError, ValueError, SessionSkillMutationLockError):
                logger.warning("插件安装授权同步失败，下轮重试：session=%s", session_id)
                snapshot_ok = False

        for kind in ("hooks",):
            want = by_kind[kind]
            have = {i.name: i for i in store.list(kind)}
            for name, cur in have.items():
                if cur.source == "account" and name not in want:
                    await self._store_io(st, store.uninstall, kind, name)
                    changed = True
                    await self._notify(session_id, kind, name, "removed", st)
            for name, item in want.items():
                cur = have.get(name)
                if cur is not None and cur.source == "manual":
                    continue
                if cur is not None and cur.digest == item.digest and item.digest:
                    continue
                try:
                    def install_cached() -> str:
                        package = store.cache_snapshot(kind, name, item.digest)
                        if package is None:
                            return "missing"
                        try:
                            fresh = store.get(kind, name)
                            if fresh is not None and fresh.source == "manual":
                                return "manual"
                            store.install(kind, name, item.digest, package)
                            return "installed"
                        finally:
                            store.discard_cache_snapshot(package)

                    outcome = await self._store_io(st, install_cached)
                    if outcome == "missing":
                        raw = await client.download(kind, name)
                        def cache_and_install() -> str:
                            package = store.cache_put_snapshot(kind, name, item.digest, raw)
                            try:
                                fresh = store.get(kind, name)
                                if fresh is not None and fresh.source == "manual":
                                    return "manual"
                                store.install(kind, name, item.digest, package)
                                return "installed"
                            finally:
                                store.discard_cache_snapshot(package)

                        outcome = await self._store_io(st, cache_and_install)
                    if outcome == "manual":
                        continue
                    if outcome != "installed":
                        raise OSError("账号资源缓存不可用")
                    was_installed = cur is not None
                    changed = True
                    await self._notify(session_id, kind, name, "installed" if was_installed else "installed-new", st)
                except PackageError as exc:
                    logger.warning("资源 %s/%s 安装失败,下轮重试: %s", kind, name, exc)
                except (HubError, OSError, SessionSkillMutationLockError) as exc:
                    logger.warning("资源 %s/%s 安装失败,下轮重试: %s", kind, name, exc)
        if changed:
            self.state(session_id).version += 1
        return snapshot_ok

    async def _notify(self, session_id: str, kind: str, name: str, action: str, st: _SessionSync | None = None) -> None:
        if self._on_change is None:
            return
        try:
            await self._on_change(session_id, kind, name, action)
            if st is not None:
                st.dirty_notify.pop((kind, name), None)
        except Exception:  # noqa: BLE001 — 通知失败不影响对账
            logger.exception("资源变更通知失败(留待下轮重试): %s/%s %s", kind, name, action)
            if st is not None:
                st.dirty_notify[(kind, name)] = action
