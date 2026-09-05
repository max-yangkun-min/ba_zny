"""账号同步:Hub 上"已安装" ⇄ 会话资源仓,一次幂等对账(设计 §3.2/§3.3)。

- 每会话一个后台任务;去抖;失败指数退避;Hub 失败 = 本轮什么都不动(保留 last-good)
- 期望集合 vs 实际集合整体对账:删多余(仅 source=account)、装缺的、digest 变的重装
- 总量上限作用于已安装总集合,不是单轮切片
- 永远不在用户等待路径上:``ensure()`` 立即返回
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field

from .hub import HubClient, HubError, InstalledItem
from .limits import LIMITS
from .store import KINDS, PackageError, ResourceStore, validate_plugin_manifest

logger = logging.getLogger(__name__)

# 安装/卸载后的通知(供 daemon 物化、技能目录失效等)
Materialized = Callable[[str, str, str, str], Awaitable[None]]  # (session_id, kind, name, "installed"|"removed")


@dataclass
class _SessionSync:
    task: asyncio.Task | None = None
    io: asyncio.Future | None = None  # 在飞的线程级 store 读写(to_thread 不可取消)
    # 通知(如 daemon 投影同步)失败的资源 → 待补发动作:digest 已落盘/资源已删,
    # 下轮对账的主循环碰不到它们——不记「动作」的话安装与卸载的通知都永远不会补发
    dirty_notify: dict[tuple[str, str], str] = field(default_factory=dict)
    last_run: float = 0.0
    failures: int = 0
    next_allowed: float = 0.0
    pending: bool = False
    version: int = 0
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    # 只罩磁盘变更(install/uninstall/cache_put)与快照复制的窄锁:
    # st.lock 横跨整轮对账含 Hub 网络 IO,拿它当快照锁会让本地工作流陪 Hub 等 20s+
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
        pre_reconcile: Callable[[str], Awaitable[None]] | None = None,
    ) -> None:
        self._store_for = store_for
        self._token_for = token_for
        self._on_change = on_change
        self._client_factory = client_factory
        self._pre_reconcile = pre_reconcile
        self._sessions: dict[str, _SessionSync] = {}
        self._blocked: set[str] = set()

    def state(self, session_id: str) -> _SessionSync:
        return self._sessions.setdefault(session_id, _SessionSync())

    def version(self, session_id: str) -> int:
        return self.state(session_id).version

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
        # 取消协程掐不断 to_thread 里的工作线程:必须等它落盘完,否则会话删除
        # 一边 rmtree 运行时目录,线程一边继续 copytree,给已删会话重建资源状态
        if st.io is not None and not st.io.done():
            try:
                await asyncio.shield(st.io)
            except Exception:  # noqa: BLE001 — 只等结束,结果不重要
                pass

    def forget(self, session_id: str) -> None:
        st = self._sessions.pop(session_id, None)
        if st is not None and st.retry_handle is not None:
            st.retry_handle.cancel()
            st.retry_handle = None

    async def _store_io(self, st: _SessionSync, fn, /, *args):
        """线程级 store 读写统一入口:登记到 st.io,供 cancel() 等待收尾。

        st.io 只在 future 真正完成时清(done_callback),不能放 finally——协程被
        cancel 时 finally 会在线程还在跑的时候就把 st.io 清掉,cancel() 无从等待;
        await 套 shield,协程取消不传染给线程 future。
        """
        async with st.store_lock:  # 与快照复制互斥,不罩任何网络 IO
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
                st.failures = 0
                st.next_allowed = now + LIMITS.sync_debounce_seconds
            else:
                st.failures += 1
                st.next_allowed = now + min(LIMITS.sync_backoff_max_seconds, 2.0 ** st.failures)
        if st.pending and not force:
            # Keep the request until the debounce window expires; otherwise a
            # change arriving during this run can be lost permanently.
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
        store = self._store_for(session_id)
        # 脏通知补发放在 Hub 请求之前:目标是本地 last-good 状态,与 Hub 可达无关。
        # 放在成功路径末尾的话,daemon 瞬断叠加 Hub 离线,投影通知永远补不上。
        for (k, n), action in list(st.dirty_notify.items()):
            cur = store.get(k, n)
            if action == "session-reconciled" or (action in {"removed", "deactivated"} and cur is None) or (action in {"installed", "installed-new", "activated", "deactivated"} and cur is not None):
                await self._notify(session_id, k, n, action, st)

        # 恢复期清扫全部放在 Hub 请求之前:崩在换目录半途的 .old 恢复(cleanup_stray)
        # 与孤儿运行快照回收都不依赖 Hub 可达——无 token/Hub 离线时资源也要先复活
        if self._pre_reconcile is not None:
            with contextlib.suppress(Exception):
                await self._pre_reconcile(session_id)
        await self._store_io(st, store.cleanup_stray)
        # Establish session defaults before installing anything so an update
        # cannot re-enable a plugin that the user deactivated.
        if hasattr(self, "_on_session_ready"):
            await self._on_session_ready(session_id)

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

        for kind in KINDS:
            want = by_kind[kind]
            if kind == "plugins":
                statuses = {status.name: status for status in store.plugin_statuses()}
                for status in statuses.values():
                    if status.name not in want:
                        with contextlib.suppress(OSError):
                            changed = store.clear_plugin_status(status.name) or changed
            have = {i.name: i for i in store.list(kind)}
            for name, cur in have.items():
                if cur.source == "account" and name not in want:
                    await self._store_io(st, store.uninstall, kind, name)
                    changed = True
                    await self._notify(session_id, kind, name, "removed", st)
            for name, item in want.items():
                cur = have.get(name)
                if cur is not None and cur.source == "manual":
                    continue  # 手装的不动
                if cur is not None and cur.digest == item.digest and item.digest:
                    if kind == "plugins":
                        try:
                            validate_plugin_manifest(cur.path, expected_name=name)
                        except PackageError as exc:
                            with contextlib.suppress(OSError):
                                changed = store.set_plugin_status(name, "invalid", str(exc)) or changed
                        except OSError as exc:
                            with contextlib.suppress(OSError):
                                changed = store.set_plugin_status(name, "error", str(exc)) or changed
                            continue
                        else:
                            if name not in statuses or statuses[name].status != "valid":
                                with contextlib.suppress(OSError):
                                    changed = store.set_plugin_status(name, "valid") or changed
                            continue  # 脏通知的补发在 _reconcile 开头统一做(不依赖 Hub 可达)
                    else:
                        continue
                try:
                    package = store.cached(kind, name, item.digest)
                    if package is None:
                        raw = await client.download(kind, name)
                        package = await self._store_io(st, store.cache_put, kind, name, item.digest, raw)
                    # 下载期间可能有手装/卸载落地:安装前用最新状态复核一次,
                    # 别让循环开头的快照盖掉这期间刚写下的手装标记。
                    fresh = store.get(kind, name)
                    if fresh is not None and fresh.source == "manual":
                        continue
                    was_installed = cur is not None
                    await self._store_io(st, store.install, kind, name, item.digest, package)
                    changed = True
                    await self._notify(session_id, kind, name, "installed" if was_installed else "installed-new", st)
                except PackageError as exc:
                    if kind == "plugins":
                        with contextlib.suppress(OSError):
                            changed = store.set_plugin_status(name, "invalid", str(exc)) or changed
                    logger.warning("资源 %s/%s 安装失败,下轮重试: %s", kind, name, exc)
                except (HubError, OSError) as exc:
                    if kind == "plugins":
                        with contextlib.suppress(OSError):
                            changed = store.set_plugin_status(name, "error", str(exc)) or changed
                    logger.warning("资源 %s/%s 安装失败,下轮重试: %s", kind, name, exc)
        if changed:
            self.state(session_id).version += 1
        return True

    async def _notify(self, session_id: str, kind: str, name: str, action: str, st: _SessionSync | None = None) -> None:
        if self._on_change is None:
            return
        try:
            await self._on_change(session_id, kind, name, action)
            if st is not None:
                st.dirty_notify.pop((kind, name), None)
        except Exception:  # noqa: BLE001 — 通知失败不影响对账,但要留脏标记下轮补发
            logger.exception("资源变更通知失败(留待下轮重试): %s/%s %s", kind, name, action)
            if st is not None:
                st.dirty_notify[(kind, name)] = action
