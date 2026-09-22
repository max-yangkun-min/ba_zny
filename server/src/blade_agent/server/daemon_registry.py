"""Daemon connection registry — 管理所有活跃的 daemon WebSocket 连接。

以 daemon_id 为 key（支持一个用户多个 daemon 实例）。
"""

from __future__ import annotations

import asyncio
import logging
import time
import uuid
from weakref import WeakValueDictionary
from dataclasses import dataclass, field

from collections.abc import Sequence

from starlette.websockets import WebSocket

from . import daemon_forward

logger = logging.getLogger(__name__)


@dataclass
class DaemonConnection:
    daemon_id: str
    user_id: str
    conn_id: str
    ws: WebSocket
    workspace: str | None = None
    hostname: str | None = None
    blade_home: str | None = None
    user_home: str | None = None
    api_url: str | None = None
    daemon_version: str | None = None
    allowed_paths: list[str] = field(default_factory=lambda: ["~/"])
    connected_at: float = field(default_factory=time.time)
    last_heartbeat: float = field(default_factory=time.time)
    _pending: dict[str, asyncio.Future] = field(default_factory=dict, repr=False)
    _send_lock: asyncio.Lock = field(default_factory=asyncio.Lock, repr=False)

    def create_request(self, method: str, params: dict | None = None) -> tuple[str, dict]:
        req_id = uuid.uuid4().hex[:12]
        msg = {"id": req_id, "method": method, "params": params or {}}
        return req_id, msg

    def register_pending(self, req_id: str) -> asyncio.Future:
        loop = asyncio.get_event_loop()
        fut: asyncio.Future = loop.create_future()
        self._pending[req_id] = fut
        return fut

    def resolve_pending(self, req_id: str, result: dict) -> bool:
        fut = self._pending.pop(req_id, None)
        if fut is None or fut.done():
            return False
        fut.set_result(result)
        return True

    def reject_all_pending(self, error: str) -> None:
        for fut in self._pending.values():
            if not fut.done():
                fut.set_exception(DaemonDisconnected(error))
        self._pending.clear()

    async def send_json(self, data: dict) -> None:
        async with self._send_lock:
            await self.ws.send_json(data)


class DaemonDisconnected(Exception):
    pass


class DaemonVersionError(Exception):
    """The connected daemon cannot handle a newer daemon RPC."""


class DaemonOfflineError(Exception):
    """daemon 离线时抛出，工具调用应返回明确错误。"""

    def __init__(self, daemon_id: str, label: str = "") -> None:
        self.daemon_id = daemon_id
        self.label = label
        msg = f"本地运行时 {label or daemon_id} 已断开，请检查 daemon 进程"
        super().__init__(msg)


class DaemonRegistry:
    """管理所有活跃的 daemon 连接。以 daemon_id 为 key。"""

    def __init__(self) -> None:
        self._handshake_locks: WeakValueDictionary[str, asyncio.Lock] = WeakValueDictionary()
        self._connections: dict[str, DaemonConnection] = {}
        self._user_daemons: dict[str, set[str]] = {}
        self._terminal_streams: dict[tuple[str, str], set[WebSocket]] = {}

    def handshake_lock(self, machine_id: str) -> asyncio.Lock:
        """Keep threaded handshakes for one machine in arrival order."""
        lock = self._handshake_locks.get(machine_id)
        if lock is None:
            lock = asyncio.Lock()
            self._handshake_locks[machine_id] = lock
        return lock

    def register(
        self,
        daemon_id: str,
        user_id: str,
        ws: WebSocket,
        workspace: str | None = None,
        hostname: str | None = None,
        blade_home: str | None = None,
        user_home: str | None = None,
        api_url: str | None = None,
        daemon_version: str | None = None,
        allowed_paths: list[str] | None = None,
    ) -> DaemonConnection:
        old = self._connections.get(daemon_id)
        if old is not None:
            old.reject_all_pending("replaced by new connection")
            logger.info("daemon replaced: daemon_id=%s", daemon_id)

        conn_id = uuid.uuid4().hex[:12]
        conn = DaemonConnection(
            daemon_id=daemon_id,
            user_id=user_id,
            conn_id=conn_id,
            ws=ws,
            workspace=workspace,
            hostname=hostname,
            blade_home=blade_home,
            user_home=user_home,
            api_url=api_url,
            daemon_version=daemon_version,
            allowed_paths=allowed_paths or ["~/"],
        )
        self._connections[daemon_id] = conn
        self._user_daemons.setdefault(user_id, set()).add(daemon_id)
        logger.info("daemon registered: id=%s user=%s hostname=%s", daemon_id, user_id, hostname)
        return conn

    def unregister(self, daemon_id: str, *, conn_id: str | None = None) -> str | None:
        conn = self._connections.get(daemon_id)
        if conn is None:
            return None
        if conn_id is not None and conn.conn_id != conn_id:
            logger.info(
                "skip stale daemon unregister: id=%s conn=%s current=%s",
                daemon_id,
                conn_id,
                conn.conn_id,
            )
            return None
        self._connections.pop(daemon_id, None)
        for key in [key for key in self._terminal_streams if key[0] == daemon_id]:
            self._terminal_streams.pop(key, None)
        user_daemons = self._user_daemons.get(conn.user_id)
        if user_daemons is not None:
            user_daemons.discard(daemon_id)
            if not user_daemons:
                del self._user_daemons[conn.user_id]
        conn.reject_all_pending("daemon disconnected")
        logger.info("daemon unregistered: id=%s user=%s", daemon_id, conn.user_id)
        return conn.user_id

    def get(self, daemon_id: str) -> DaemonConnection | None:
        return self._connections.get(daemon_id)

    def is_online(self, daemon_id: str) -> bool:
        return daemon_id in self._connections

    async def is_online_async(self, daemon_id: str) -> bool:
        """跨 worker 的在线判定。

        ``is_online`` 只能看到本进程的连接表。多 worker 下 daemon 连接在
        daemon worker 手里，其他 worker 直接调 ``is_online`` 会把在线误判成
        离线；异步版本先查本地，再向 daemon worker 确认。调用方在异步
        上下文里应优先用它。
        """
        if daemon_id in self._connections:
            return True
        if not daemon_forward.is_forwarding_enabled():
            return False
        return await daemon_forward.forward_online(daemon_id)

    async def online_ids_async(self, daemon_ids: Sequence[str]) -> dict[str, bool]:
        """批量跨 worker 在线判定，返回 ``{daemon_id: online}``。

        列表类调用方应当用它而不是逐台 ``is_online_async``：后者每台一次
        跨 worker 往返并新建连接，设备数一多就成了无界扇出。未出现在结果
        里的 id 按不在线处理。
        """
        ids = [item for item in dict.fromkeys(daemon_ids) if item]
        result = {i: True for i in ids if i in self._connections}
        pending = [i for i in ids if i not in result]
        if pending and daemon_forward.is_forwarding_enabled():
            forwarded = await daemon_forward.forward_online_many(pending)
            result.update({i: bool(forwarded.get(i, False)) for i in pending})
        else:
            result.update({i: False for i in pending})
        return result

    def get_user_online_daemons(self, user_id: str) -> list[str]:
        return list(self._user_daemons.get(user_id, set()))

    async def disconnect_user_daemons(self, user_id: str, *, reason: str) -> int:
        daemon_ids = list(self._user_daemons.get(user_id, set()))
        disconnected = 0
        for daemon_id in daemon_ids:
            conn = self.get(daemon_id)
            if conn is None or conn.user_id != user_id:
                continue
            try:
                await conn.ws.close(code=4002, reason=reason)
            except Exception:
                logger.warning("failed to close daemon websocket: id=%s", daemon_id, exc_info=True)
            if self.unregister(daemon_id, conn_id=conn.conn_id) is not None:
                disconnected += 1
        return disconnected

    def update_heartbeat(self, daemon_id: str) -> None:
        conn = self.get(daemon_id)
        if conn is not None:
            conn.last_heartbeat = time.time()

    async def send_request(
        self, daemon_id: str, method: str, params: dict | None = None, timeout: float = 120
    ) -> dict:
        conn = self.get(daemon_id)
        if conn is None:
            # 多 worker 下连接可能在本进程之外：转给持有它的 daemon worker，
            # 而不是直接报“未连接”。本地命中时下面的路径不变。
            if daemon_forward.is_forwarding_enabled():
                return await daemon_forward.forward_rpc(daemon_id, method, params, timeout)
            raise DaemonDisconnected(f"daemon {daemon_id} not connected")
        # 只有较新的 daemon 才实现这些方法。是否支持由 daemon 自己的应答决定
        # （下面的 unknown_method 分支），不看它自报的版本号：按版本号预判会把
        # 能正常应答的自建或回移 daemon 直接挡在外面。这个集合只用来在失败时
        # 换一句"请升级 daemon"的提示。
        newer_daemon_methods = {
            "native_session_init", "native_chat", "native_respond", "native_cancel",
            "runtime_inventory_refresh",
            "terminal_session_start", "terminal_session_list", "terminal_session_input", "terminal_session_poll",
            "terminal_session_resize", "terminal_session_stop",
        }
        req_id, msg = conn.create_request(method, params)
        fut = conn.register_pending(req_id)
        await conn.send_json(msg)
        try:
            result = await asyncio.wait_for(fut, timeout=timeout)
            if (
                isinstance(result, dict)
                and not result.get("ok", True)
                and result.get("code") == "unknown_method"
            ):
                raise DaemonVersionError("当前 daemon 版本过低，请升级 daemon 后再使用该功能")
            return result
        except DaemonDisconnected as exc:
            if method in newer_daemon_methods:
                raise DaemonVersionError("当前 daemon 版本过低或已崩溃，请升级 daemon 后重试") from exc
            raise
        except asyncio.TimeoutError:
            conn._pending.pop(req_id, None)
            raise DaemonDisconnected(f"daemon RPC timeout: {method}")

    async def send_config_update(self, daemon_id: str, allowed_paths: list[str]) -> None:
        conn = self.get(daemon_id)
        if conn is None:
            return
        conn.allowed_paths = allowed_paths
        try:
            await conn.send_json({"type": "config_update", "allowed_paths": allowed_paths})
        except Exception:
            logger.warning("failed to push config to daemon: id=%s", daemon_id, exc_info=True)

    async def subscribe_terminal(self, daemon_id: str, session_id: str, websocket: WebSocket) -> None:
        self._terminal_streams.setdefault((daemon_id, session_id), set()).add(websocket)

    async def unsubscribe_terminal(self, daemon_id: str, session_id: str, websocket: WebSocket) -> None:
        key = (daemon_id, session_id)
        subscribers = self._terminal_streams.get(key)
        if subscribers is None:
            return
        subscribers.discard(websocket)
        if not subscribers:
            self._terminal_streams.pop(key, None)

    async def broadcast_terminal(self, daemon_id: str, session_id: str, data: dict) -> None:
        subscribers = list(self._terminal_streams.get((daemon_id, session_id), ()))
        if not subscribers:
            return
        stale: list[WebSocket] = []
        for websocket in subscribers:
            try:
                await websocket.send_json(data)
            except Exception:
                stale.append(websocket)
        for websocket in stale:
            await self.unsubscribe_terminal(daemon_id, session_id, websocket)
