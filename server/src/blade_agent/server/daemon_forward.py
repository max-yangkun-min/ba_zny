"""Service-authenticated client for the Go Daemon connection owner."""

from __future__ import annotations

import asyncio
import logging
import os
from collections.abc import Sequence

import httpx

from . import service_auth
from .internal_http import internal_async_client

logger = logging.getLogger(__name__)

GO_INTERNAL_URL = "http://127.0.0.1:18021"
RPC_PATH = "/internal/daemon/rpc"
ONLINE_PATH = "/internal/daemon/online"
ONLINE_BATCH_PATH = "/internal/daemon/online-batch"
ONLINE_BATCH_MAX_IDS = 200

_TRANSPORT_MARGIN_SECONDS = 5.0


def daemon_worker_url() -> str:
    """daemon worker 的内部地址；本进程就是 daemon worker 或未启用多 worker 时为空。

    单实例部署不设 ``BLADE_AGENT_DAEMON_WORKER_URL``，转发路径整个不启用，
    行为与原来一致。
    """
    return (os.environ.get("BLADE_AGENT_DAEMON_WORKER_URL") or "").strip().rstrip("/")


def is_forwarding_enabled() -> bool:
    """Whether legacy session traffic uses the dedicated Python worker."""
    if (os.environ.get("BLADE_AGENT_IS_DAEMON_WORKER") or "").strip() == "1":
        return False
    return bool(daemon_worker_url())


async def forward_online(daemon_id: str, timeout: float = 10.0) -> bool:
    try:
        async with internal_async_client(timeout=timeout, headers=await _headers()) as client:
            response = await client.get(
                f"{GO_INTERNAL_URL}{ONLINE_PATH}", params={"daemon_id": daemon_id}
            )
    except httpx.TimeoutException as exc:
        raise DaemonForwardTimeout("daemon online lookup timed out") from exc
    except httpx.HTTPError as exc:
        raise DaemonForwardUnavailable("Go daemon service unreachable") from exc
    if response.status_code != 200:
        raise _error_from_response(response, "online")
    body = _response_object(response)
    if not isinstance(body.get("online"), bool):
        raise DaemonForwardUnavailable("Go daemon service returned an unexpected online status")
    return body["online"]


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
    if not ids:
        return {}
    result: dict[str, bool] = {}
    for start in range(0, len(ids), ONLINE_BATCH_MAX_IDS):
        result.update(await _forward_online_chunk(ids[start : start + ONLINE_BATCH_MAX_IDS], timeout))
    return result


async def _forward_online_chunk(
    ids: list[str], timeout: float
) -> dict[str, bool]:
    url = GO_INTERNAL_URL
    try:
        async with internal_async_client(timeout=timeout, headers=await _headers()) as client:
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
    url = GO_INTERNAL_URL
    payload = {
        "daemon_id": daemon_id,
        "method": method,
        "params": params or {},
        "timeout": timeout,
    }
    try:
        async with internal_async_client(
            timeout=timeout + _TRANSPORT_MARGIN_SECONDS, headers=await _headers()
        ) as client:
            response = await client.post(f"{url}{RPC_PATH}", json=payload)
    except httpx.TimeoutException as exc:
        raise DaemonForwardTimeout(f"daemon RPC timeout: {method}") from exc
    except httpx.HTTPError as exc:
        raise DaemonForwardUnavailable(f"Go daemon service unreachable: {exc}") from exc

    if response.status_code != 200:
        raise _error_from_response(response, method)
    body = _response_object(response)
    if not isinstance(body.get("result"), dict):
        raise DaemonForwardUnavailable("Go daemon service returned an unexpected RPC result")
    return body["result"]


def _response_object(response: httpx.Response) -> dict:
    try:
        body = response.json()
    except ValueError as exc:
        raise DaemonForwardUnavailable("Go daemon service returned invalid JSON") from exc
    if not isinstance(body, dict):
        raise DaemonForwardUnavailable("Go daemon service returned an unexpected body")
    return body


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

    from .daemon_registry import DaemonDisconnected, DaemonVersionError

    if response.status_code == 504:
        return DaemonForwardTimeout(detail or f"daemon RPC timeout: {method}")
    if response.status_code == 410:
        return DaemonVersionError(detail or "当前 daemon 版本过低，请升级 daemon 后再使用该功能")
    if response.status_code == 409:
        return DaemonDisconnected(detail or f"daemon {method} not connected")
    return DaemonForwardUnavailable(detail or f"Go daemon service rejected the request ({response.status_code})")


class DaemonForwardUnavailable(RuntimeError):
    """Go connection owner unavailable."""


class DaemonForwardTimeout(TimeoutError):
    """The daemon or the internal transport timed out."""


async def _headers() -> dict[str, str]:
    key = await asyncio.to_thread(service_auth._load_or_create_key)
    return {"Authorization": "Bearer " + key.hex()}


async def forward_control(operation: str, payload: dict) -> dict:
    try:
        async with internal_async_client(timeout=10, headers=await _headers()) as client:
            response = await client.post(f"{GO_INTERNAL_URL}/internal/daemon/{operation}", json=payload)
    except httpx.TimeoutException as exc:
        raise DaemonForwardTimeout(f"daemon control timeout: {operation}") from exc
    except httpx.HTTPError as exc:
        raise DaemonForwardUnavailable(f"Go daemon service unreachable: {exc}") from exc
    if response.status_code != 200:
        raise _error_from_response(response, operation)
    return _response_object(response)
