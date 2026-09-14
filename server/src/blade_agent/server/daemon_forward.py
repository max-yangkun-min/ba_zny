"""把 daemon 相关调用转发给持有连接的 worker。

单容器内多 uvicorn 时，daemon 的 WebSocket 连接只存在于 daemon worker 的
进程里。其他 worker 需要发 daemon RPC 时，本进程查不到连接，必须经内部
HTTP 端点转给 daemon worker。

这里不广播在线状态：广播只能让 ``is_online`` 返回对的值，而真正发请求的
worker 依然拿不到 WebSocket 对象，结果是“显示在线、一操作就失败”——错误
暴露得更晚。所以在线查询和 RPC 都走同一条转发路径。

daemon RPC 是从业务逻辑内部发起的（例如 ``chat_groups`` 里的一次
``send_request``），不是独立 URL 路径，nginx 无法按路径分流，这也是必须
在应用层转发而不是靠 nginx 的原因。
"""

from __future__ import annotations

import logging
import os
from collections.abc import Sequence

import httpx

from .internal_http import internal_async_client

logger = logging.getLogger(__name__)

# daemon worker 上暴露的内部端点。非 daemon worker 通过它们转发。
RPC_PATH = "/internal/daemon/rpc"
ONLINE_PATH = "/internal/daemon/online"
ONLINE_BATCH_PATH = "/internal/daemon/online-batch"
#: 批量在线查询单次能带的最大 id 数。查询串是 GET，得防着超长 URL：
#: 设备数远超这个值时分批问，仍然比逐台一次连接便宜得多。
ONLINE_BATCH_MAX_IDS = 200

# RPC 本身的 timeout 由调用方给出；这里只给协议层留一点余量，避免客户端
# 比服务端更早放弃导致服务端继续等一个已经没人要的结果。
_TRANSPORT_MARGIN_SECONDS = 5.0


def daemon_worker_url() -> str:
    """daemon worker 的内部地址；本进程就是 daemon worker 或未启用多 worker 时为空。

    单实例部署不设 ``BLADE_AGENT_DAEMON_WORKER_URL``，转发路径整个不启用，
    行为与原来一致。
    """
    return (os.environ.get("BLADE_AGENT_DAEMON_WORKER_URL") or "").strip().rstrip("/")


def is_forwarding_enabled() -> bool:
    """本进程是否需要把 daemon 调用转发出去。

    daemon worker 自己设了 ``BLADE_AGENT_IS_DAEMON_WORKER=1``，它持有连接，
    永远本地处理。
    """
    if (os.environ.get("BLADE_AGENT_IS_DAEMON_WORKER") or "").strip() == "1":
        return False
    return bool(daemon_worker_url())


async def forward_online(daemon_id: str, timeout: float = 10.0) -> bool:
    """向 daemon worker 查询某个 daemon 是否在线。

    查询失败按“不在线”处理并记日志：调用方拿到的语义是“现在不能对这个
    daemon 发请求”，而连接不可达确实满足这个语义。若返回 True 反而会让
    后续 RPC 失败得更晚。
    """
    url = daemon_worker_url()
    if not url:
        return False
    try:
        async with internal_async_client(timeout=timeout) as client:
            response = await client.get(f"{url}{ONLINE_PATH}", params={"daemon_id": daemon_id})
    except httpx.HTTPError as exc:
        logger.warning("daemon online probe failed: id=%s error=%s", daemon_id, exc)
        return False
    if response.status_code != 200:
        logger.warning("daemon online probe rejected: id=%s status=%s", daemon_id, response.status_code)
        return False
    try:
        payload = response.json()
    except ValueError:
        logger.warning("daemon online probe returned invalid JSON: id=%s", daemon_id)
        return False
    return bool(payload.get("online"))


async def forward_online_many(
    daemon_ids: Sequence[str], timeout: float = 10.0
) -> dict[str, bool]:
    """一次问完多台电脑的在线状态，返回 ``{daemon_id: online}``。

    列表页每 5 秒轮询一次，逐台转发会让内部连接数随设备数无界扇出：
    每次 ``forward_online`` 都新建 client 和连接。这里一次问完，无论多少台
    电脑都只占一个连接。查询失败一律按不在线处理，与单台版语义一致；
    未出现在结果里的 id 由调用方按“不在线”处理。
    """
    ids = [item for item in dict.fromkeys(daemon_ids) if item]
    if not ids or not daemon_worker_url():
        return {}
    result: dict[str, bool] = {}
    for start in range(0, len(ids), ONLINE_BATCH_MAX_IDS):
        result.update(await _forward_online_chunk(ids[start : start + ONLINE_BATCH_MAX_IDS], timeout))
    return result


async def _forward_online_chunk(
    ids: list[str], timeout: float
) -> dict[str, bool]:
    url = daemon_worker_url()
    try:
        async with internal_async_client(timeout=timeout) as client:
            response = await client.get(
                f"{url}{ONLINE_BATCH_PATH}", params={"daemon_ids": ",".join(ids)}
            )
    except httpx.HTTPError as exc:
        logger.warning("daemon online probe failed: ids=%s error=%s", ids, exc)
        return {}
    if response.status_code != 200:
        logger.warning("daemon online probe rejected: ids=%s status=%s", ids, response.status_code)
        return {}
    try:
        payload = response.json()
    except ValueError:
        logger.warning("daemon online probe returned invalid JSON: ids=%s", ids)
        return {}
    online = payload.get("online") if isinstance(payload, dict) else None
    if not isinstance(online, dict):
        logger.warning("daemon online probe returned an unexpected body: ids=%s", ids)
        return {}
    return {str(key): bool(value) for key, value in online.items()}


async def forward_rpc(
    daemon_id: str, method: str, params: dict | None, timeout: float
) -> dict:
    """把一次 daemon RPC 转发给 daemon worker，返回 daemon 的原始应答。

    超时与连接失败区分上报，与直连 ``send_request`` 的异常语义对齐，调用方
    不需要知道请求是本地还是转发的。
    """
    url = daemon_worker_url()
    if not url:
        raise DaemonForwardUnavailable("daemon worker is not configured")
    payload = {
        "daemon_id": daemon_id,
        "method": method,
        "params": params or {},
        "timeout": timeout,
    }
    try:
        async with internal_async_client(
            timeout=timeout + _TRANSPORT_MARGIN_SECONDS
        ) as client:
            response = await client.post(f"{url}{RPC_PATH}", json=payload)
    except httpx.TimeoutException as exc:
        raise DaemonForwardTimeout(f"daemon RPC timeout: {method}") from exc
    except httpx.HTTPError as exc:
        raise DaemonForwardUnavailable(f"daemon worker unreachable: {exc}") from exc

    if response.status_code != 200:
        raise _error_from_response(response, method)
    try:
        body = response.json()
    except ValueError as exc:
        raise DaemonForwardUnavailable("daemon worker returned invalid JSON") from exc
    if not isinstance(body, dict) or "result" not in body:
        raise DaemonForwardUnavailable("daemon worker returned an unexpected body")
    return body["result"]


def _error_from_response(response: httpx.Response, method: str) -> Exception:
    """把 daemon worker 上报的错误还原成调用方原本会看到的异常类型。

    错误的分类必须在这里保真：调用方按异常类型决定提示文案（例如
    ``DaemonVersionError`` 会提示升级 daemon），转发后丢掉类型会让用户看到
    一句无关的错误。
    """
    detail = ""
    try:
        payload = response.json()
        if isinstance(payload, dict):
            detail = str(payload.get("detail") or "")
    except ValueError:
        detail = ""

    # 延迟导入避免循环：daemon_registry 会 import 本模块。
    from .daemon_registry import DaemonDisconnected, DaemonVersionError

    if response.status_code == 504:
        return DaemonForwardTimeout(detail or f"daemon RPC timeout: {method}")
    if response.status_code == 410:
        return DaemonVersionError(detail or "当前 daemon 版本过低，请升级 daemon 后再使用该功能")
    if response.status_code == 409:
        return DaemonDisconnected(detail or f"daemon {method} not connected")
    return DaemonForwardUnavailable(detail or f"daemon worker rejected the request ({response.status_code})")


class DaemonForwardUnavailable(RuntimeError):
    """daemon worker 不可达或拒绝了请求。"""


class DaemonForwardTimeout(TimeoutError):
    """转发超时，语义等同直连时的 ``asyncio.TimeoutError``。"""
