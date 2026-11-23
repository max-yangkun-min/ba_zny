"""Connection operations backed by the Go Daemon channel."""

from collections.abc import Sequence

from . import daemon_forward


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
    async def is_online_async(self, daemon_id: str) -> bool:
        return await daemon_forward.forward_online(daemon_id)

    async def online_ids_async(self, daemon_ids: Sequence[str]) -> dict[str, bool]:
        online = await daemon_forward.forward_online_many(daemon_ids)
        return {item: online.get(item, False) for item in daemon_ids if item}

    async def send_request(
        self, daemon_id: str, method: str, params: dict | None = None, timeout: float = 120
    ) -> dict:
        return await daemon_forward.forward_rpc(daemon_id, method, params, timeout)

    async def disconnect_user_daemons(self, user_id: str, *, reason: str) -> int:
        result = await daemon_forward.forward_control(
            "disconnect", {"user_id": user_id, "reason": reason}
        )
        return result["disconnected"]

    async def send_config_update(self, daemon_id: str) -> None:
        await daemon_forward.forward_control("allowed-paths", {"daemon_id": daemon_id})
