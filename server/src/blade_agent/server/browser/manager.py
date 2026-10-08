"""BrowserChannelManager：插件连接表、tab 绑定表与命令 Future 表。

所有状态放进程内存（与 Socket.IO 内存房间模型一致，假设单 ASGI 进程）：

- 连接表 ``user_id -> {client_id -> BrowserClient}``，同一用户可挂多个插件实例
- 绑定表 ``session_id -> Binding``，一个会话同时只控制一个 tab；
  反向索引 ``(user_id, client_id, tab_id) -> session_id`` 保证一个 tab 只归属一个会话
  （client_id 由插件自报，索引必须带 user_id 维度，防止跨用户碰撞顶掉他人绑定）
- 命令表 ``command_id -> _PendingCommand``，at-most-once：断线/解绑即失败，
  迟到回包（或来自其他连接的回包）直接丢弃

所有解绑入口（popup 解绑、停止按钮、tab 关闭）都发生在插件侧，
插件本地存储即绑定的事实来源；server 重启后由插件重连时 ``register`` 恢复。
"""

from __future__ import annotations

import asyncio
import logging
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable

from starlette.websockets import WebSocketDisconnect

logger = logging.getLogger(__name__)

# 必须小于 blade CLI 的 HTTP 超时（30s），保证超时由 server 以 504 语义返回，
# 而不是 CLI 先断连报网络错误
COMMAND_TIMEOUT_SECONDS = 25.0

SendFn = Callable[[dict[str, Any]], Awaitable[None]]


class BrowserChannelError(Exception):
    """通道层错误。``code`` 供 REST 层映射 HTTP 状态码、CLI 映射退出码。"""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def _offline_error() -> BrowserChannelError:
    return BrowserChannelError(
        "extension_offline",
        "用户的浏览器插件未连接。请提示用户安装 Blade 浏览器插件并在插件中填入 API key 连接。",
    )


def _no_bound_tab_error() -> BrowserChannelError:
    return BrowserChannelError(
        "no_bound_tab",
        "当前会话没有绑定的浏览器页面。先用 open 打开新页面，或请用户在插件中把页面指派给本会话。",
    )


@dataclass
class BrowserClient:
    """一条插件 WebSocket 连接。"""

    client_id: str
    user_id: str
    send: SendFn
    connected_at: datetime = field(default_factory=lambda: datetime.now(timezone.utc))
    # 插件上报的构建标识（EXTENSION_BUILD_ID），只用于「更新已生效」状态展示。
    build_id: str | None = None


@dataclass
class Binding:
    """会话 ↔ tab 的绑定关系。"""

    session_id: str
    user_id: str
    client_id: str
    tab_id: int
    url: str | None = None
    title: str | None = None


@dataclass
class _PendingCommand:
    future: asyncio.Future[dict[str, Any]]
    user_id: str
    client_id: str
    session_id: str


class BrowserChannelManager:
    """单进程内的插件连接 / 绑定 / 命令编排。仅在事件循环线程中调用。"""

    def __init__(self) -> None:
        self._clients: dict[str, dict[str, BrowserClient]] = {}
        self._bindings: dict[str, Binding] = {}
        self._tab_index: dict[tuple[str, str, int], str] = {}
        self._pending: dict[str, _PendingCommand] = {}

    # ---------- 连接生命周期 ----------

    def register_client(
        self, user_id: str, client_id: str, send: SendFn, build_id: str | None = None
    ) -> BrowserClient:
        client = BrowserClient(client_id=client_id, user_id=user_id, send=send, build_id=build_id)
        self._clients.setdefault(user_id, {})[client_id] = client
        return client

    def unregister_client(self, client: BrowserClient) -> None:
        user_clients = self._clients.get(client.user_id, {})
        if user_clients.get(client.client_id) is not client:
            return  # 同 client_id 的新连接已顶替，旧连接的清理不再生效
        user_clients.pop(client.client_id, None)
        if not user_clients:
            self._clients.pop(client.user_id, None)
        self._fail_pending(
            lambda p: p.user_id == client.user_id and p.client_id == client.client_id,
            _offline_error(),
        )
        for session_id in [
            b.session_id
            for b in self._bindings.values()
            if b.user_id == client.user_id and b.client_id == client.client_id
        ]:
            self._remove_binding(session_id)

    # ---------- 绑定管理（均由插件消息触发） ----------

    async def restore_bindings(
        self, client: BrowserClient, bindings: list[dict[str, Any]]
    ) -> None:
        """``register`` 消息：插件重连后恢复其本地保存的绑定。"""
        for item in bindings:
            session_id = item.get("session_id")
            tab_id = item.get("tab_id")
            if isinstance(session_id, str) and isinstance(tab_id, int):
                await self.bind(
                    client,
                    tab_id=tab_id,
                    session_id=session_id,
                    url=_opt_str(item.get("url")),
                    title=_opt_str(item.get("title")),
                )

    async def bind(
        self,
        client: BrowserClient,
        *,
        tab_id: int,
        session_id: str,
        url: str | None = None,
        title: str | None = None,
    ) -> None:
        """建立绑定；被接管的旧绑定取消其 in-flight 命令并通知所在插件实例解绑。"""
        displaced: list[Binding] = []
        old_same_session = self._bindings.get(session_id)
        if old_same_session is not None:
            displaced.append(old_same_session)
            self._remove_binding(session_id)
        owner = self._tab_index.get((client.user_id, client.client_id, tab_id))
        if owner is not None and owner != session_id:
            displaced.append(self._bindings[owner])
            self._remove_binding(owner)
        binding = Binding(
            session_id=session_id,
            user_id=client.user_id,
            client_id=client.client_id,
            tab_id=tab_id,
            url=url,
            title=title,
        )
        self._bindings[session_id] = binding
        self._tab_index[(client.user_id, client.client_id, tab_id)] = session_id

        for old in displaced:
            if old.client_id == client.client_id and old.tab_id == tab_id:
                continue  # 同一 tab 重新绑定，不算接管
            self._fail_pending(
                lambda p, sid=old.session_id: p.session_id == sid,
                BrowserChannelError(
                    "binding_changed", "绑定已变更：该会话的页面被新的 open 或用户指派接管。"
                ),
            )
            await self._send_unbound(old)

    async def _send_unbound(self, binding: Binding) -> None:
        """通知被接管绑定所在的插件实例清掉本地绑定（防止重连 register 复活旧绑定）。"""
        owner_client = self._clients.get(binding.user_id, {}).get(binding.client_id)
        if owner_client is None:
            return
        try:
            await owner_client.send({"type": "unbound", "tab_id": binding.tab_id})
        except Exception:
            logger.warning("send unbound notification failed", exc_info=True)

    def unbind(self, client: BrowserClient, *, tab_id: int, stopped_by_user: bool = True) -> None:
        session_id = self._tab_index.get((client.user_id, client.client_id, tab_id))
        if session_id is None:
            return
        self._remove_binding(session_id)
        if stopped_by_user:
            self._fail_pending(
                lambda p: p.session_id == session_id,
                BrowserChannelError("stopped_by_user", "用户已停止智能体对该页面的控制。"),
            )

    def tab_closed(self, client: BrowserClient, *, tab_id: int) -> None:
        session_id = self._tab_index.get((client.user_id, client.client_id, tab_id))
        if session_id is None:
            return
        self._remove_binding(session_id)
        self._fail_pending(
            lambda p: p.session_id == session_id,
            BrowserChannelError("tab_closed", "绑定的页面已被关闭。可用 open 重新打开页面。"),
        )

    def _remove_binding(self, session_id: str) -> None:
        binding = self._bindings.pop(session_id, None)
        if binding is not None:
            self._tab_index.pop((binding.user_id, binding.client_id, binding.tab_id), None)

    # ---------- 命令下发 ----------

    async def send_command(
        self,
        *,
        user_id: str,
        session_id: str,
        action: str,
        args: dict[str, Any],
        timeout: float = COMMAND_TIMEOUT_SECONDS,
    ) -> dict[str, Any]:
        """下发指令并等待插件回包。

        ``open`` 首次使用时路由到该用户最新连接的插件实例；如果会话已经绑定
        tab，则从当前绑定 tab 发起 open，让插件能把新页面继承到同一浏览器助手
        上下文。其余 action 必须已有绑定，路由到绑定所在的插件连接。
        """
        if action == "open":
            binding = self._bindings.get(session_id)
            if binding is not None and binding.user_id == user_id:
                client = self._clients.get(user_id, {}).get(binding.client_id)
                if client is None:
                    self._remove_binding(session_id)
                    raise _offline_error()
                tab_id = binding.tab_id
            else:
                client = self._latest_client(user_id)
                tab_id = None
        else:
            binding = self._bindings.get(session_id)
            if binding is None or binding.user_id != user_id:
                if not self._clients.get(user_id):
                    raise _offline_error()
                raise _no_bound_tab_error()
            client = self._clients.get(user_id, {}).get(binding.client_id)
            if client is None:
                self._remove_binding(session_id)
                raise _offline_error()
            tab_id = binding.tab_id

        command_id = uuid.uuid4().hex
        future: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._pending[command_id] = _PendingCommand(
            future=future,
            user_id=client.user_id,
            client_id=client.client_id,
            session_id=session_id,
        )
        message: dict[str, Any] = {
            "type": "execute",
            "id": command_id,
            "action": action,
            "args": args,
        }
        if tab_id is not None:
            message["tab_id"] = tab_id
        try:
            await client.send(message)
            result = await asyncio.wait_for(future, timeout)
        except asyncio.CancelledError:
            raise
        except asyncio.TimeoutError:
            raise BrowserChannelError(
                "command_timeout",
                f"浏览器插件 {int(timeout)} 秒内未返回结果。页面可能卡住，可用 screenshot 查看状态。",
            ) from None
        except (OSError, RuntimeError, WebSocketDisconnect) as exc:
            # WebSocket 断线与 receive loop 的 unregister 不是原子操作：命令
            # 可能刚选中一个 client，send_json 才发现底层连接已关闭。这个
            # 竞态属于插件离线，不应冒成未处理异常（REST 500/Sentry），也
            # 不应让 CLI 等满 25 秒才得到 command_timeout。
            logger.info(
                "browser command send failed; treating client as offline user=%s client=%s: %s",
                client.user_id,
                client.client_id,
                exc,
            )
            self.unregister_client(client)
            # unregister_client() fails this command's future together with any
            # other in-flight commands. Consume that exception before replacing
            # it with the send-side error, otherwise asyncio reports an
            # un-retrieved Future exception for every disconnect race.
            if future.done() and not future.cancelled():
                future.exception()
            raise _offline_error() from exc
        finally:
            self._pending.pop(command_id, None)

        if action == "open" and result.get("ok"):
            data = result.get("data") or {}
            new_tab_id = data.get("tab_id")
            if isinstance(new_tab_id, int):
                await self.bind(
                    client,
                    tab_id=new_tab_id,
                    session_id=session_id,
                    url=_opt_str(data.get("url")) or _opt_str(args.get("url")),
                    title=_opt_str(data.get("title")),
                )
                try:
                    await client.send(
                        {"type": "bound", "tab_id": new_tab_id, "session_id": session_id}
                    )
                except Exception:
                    logger.warning("send bound notification failed", exc_info=True)
        return result

    def resolve_result(
        self, client: BrowserClient, command_id: str, result: dict[str, Any]
    ) -> None:
        pending = self._pending.get(command_id)
        if (
            pending is None
            or pending.user_id != client.user_id
            or pending.client_id != client.client_id
        ):
            logger.info("drop stale browser result command_id=%s", command_id)
            return
        if not pending.future.done():
            pending.future.set_result(result)

    def _fail_pending(
        self, predicate: Callable[[_PendingCommand], bool], error: BrowserChannelError
    ) -> None:
        for pending in list(self._pending.values()):
            if predicate(pending) and not pending.future.done():
                pending.future.set_exception(
                    BrowserChannelError(error.code, error.message)
                )

    def _latest_client(self, user_id: str) -> BrowserClient:
        clients = self._clients.get(user_id)
        if not clients:
            raise _offline_error()
        return max(clients.values(), key=lambda c: c.connected_at)

    # ---------- 状态查询 ----------

    def status(self, *, user_id: str, session_id: str) -> dict[str, Any]:
        clients = [
            {
                "client_id": c.client_id,
                "connected_at": c.connected_at.isoformat(),
                "build_id": c.build_id,
            }
            for c in self._clients.get(user_id, {}).values()
        ]
        binding = self._bindings.get(session_id)
        bound_tab = None
        if binding is not None and binding.user_id == user_id:
            bound_tab = {
                "tab_id": binding.tab_id,
                "client_id": binding.client_id,
                "url": binding.url,
                "title": binding.title,
            }
        return {"online": bool(clients), "clients": clients, "bound_tab": bound_tab}

    def clients_status(self, *, user_id: str) -> dict[str, Any]:
        """返回当前用户的插件连接状态，供设置页展示安装/连接/升级三态。

        这里只暴露当前用户自己的连接和构建标识，不返回 tab 或其他会话信息；
        浏览器命令仍必须通过带 session_id 的 ``/api/browser/status`` 校验归属。
        """
        clients = [
            {
                "client_id": client.client_id,
                "connected_at": client.connected_at.isoformat(),
                "build_id": client.build_id,
            }
            for client in self._clients.get(user_id, {}).values()
        ]
        return {"online": bool(clients), "clients": clients}


def _opt_str(value: Any) -> str | None:
    return value if isinstance(value, str) and value else None
