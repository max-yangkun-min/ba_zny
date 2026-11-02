"""BA 与沙盒内手机隧道服务之间的桥。

两条方向完全不同的链路，放在同一个模块是因为它们共享同一份"怎么找到隧道服务"
的推导：

- **手机拨进来**（:func:`open_tunnel`）：后端校验手机密钥 → 找到该用户正在跑的
  沙盒 → 连上它内部的 WebSocket 入口 → 双向泵字节。
- **浏览器/前端要东西**（:func:`mobiled_request` / :func:`mobiled_whep`）：会话
  归属校验 → 连同一个内网端口，转发一次 HTTP 请求。

沙盒没有在跑时**不唤醒它**：用户只是看一眼手机列表，不该顺带拉起一台云电脑。
需要唤醒的路径（用户真的点了画面）由前端另外走一次显式 warmup。
"""

from __future__ import annotations

from typing import Protocol, cast

import asyncio
import logging
from dataclasses import dataclass

import httpx
import websockets

from blade_agent.host.sandbox.mobiled import MOBILED_CONTROL_PORT, MobiledDormant
from blade_agent.server.internal_http import internal_async_client, internal_websocket

logger = logging.getLogger(__name__)

#: 控制面请求超时。健康探测和 WHEP 都是本地容器内一跳，不需要更长。
_CONTROL_TIMEOUT = httpx.Timeout(15.0)


class TunnelUnavailable(Exception):
    """隧道服务这一侧暂时不可用。``reason`` 直接展示给用户。"""

    def __init__(self, reason: str, *, dormant: bool = False) -> None:
        super().__init__(reason)
        self.reason = reason
        self.dormant = dormant


@dataclass(frozen=True)
class TunnelEndpoint:
    """一个正在跑的沙盒里的隧道服务入口。"""

    host_port: int
    token: str | None

    def http_base(self) -> str:
        # 与 browserd 同形：宿主回环 + 随机端口，由 BSS 容器属性推导。
        return f"http://127.0.0.1:{self.host_port}"

    def headers(self) -> dict[str, str]:
        # 只发 X-Mobiled-Token，**不要**加 mirror_auth_headers 的 Authorization。
        # mobiled 先看 Authorization，看到 BSS 的服务 token 就当成手机隧道凭据去比，
        # 必然 401——而 X-Mobiled-Token 明明是对的。browserd 需要 BSS 凭据是因为
        # 它挂在镜像代理后面，mobiled 直连容器，不需要。
        return {"X-Mobiled-Token": self.token or ""}


async def resolve_endpoint(engine: object, user_id: str) -> TunnelEndpoint:
    """找到该用户正在跑的沙盒里的隧道服务入口。

    抛 :class:`TunnelUnavailable`：沙盒没在跑（``dormant=True``）、端口还没发布、
    或者 BSS 这一代还没有 ``mobiled_host_port`` 字段。
    """
    provider = await _build_provider(engine, user_id)
    try:
        endpoint = await provider.resolve_mobiled_endpoint()
    except MobiledDormant as exc:
        raise TunnelUnavailable(
            "电脑端还没准备好，打开一次对话就能唤醒", dormant=True
        ) from exc
    except Exception as exc:  # noqa: BLE001 - 任何 BSS 故障都是"暂时不可用"
        logger.warning("查询手机隧道服务端点失败 user=%s: %s", user_id, exc)
        raise TunnelUnavailable("电脑端状态查询失败，稍后重试") from exc
    finally:
        await provider.disconnect()

    if endpoint is None:
        host_port = getattr(provider, "mobiled_host_port", 0)
        if not host_port:
            raise TunnelUnavailable("电脑端还没准备好，打开一次对话后再连")
        raise TunnelUnavailable("电脑端正在准备，稍等几秒再试")
    return TunnelEndpoint(host_port=endpoint.host_port, token=endpoint.token)


class _ResolvedEndpoint(Protocol):
    """host 层解析出来的端点。字段名与 MobiledEndpoint 对齐。"""

    @property
    def host_port(self) -> int: ...

    @property
    def token(self) -> str | None: ...


class _MobiledProvider(Protocol):
    """这里只用到 provider 的两个能力。

    用 Protocol 而不是 Any：写错方法名时静态检查能拦住，而 ``object`` 会让
    pyright 把每个属性访问都报成错误。
    """

    @property
    def mobiled_host_port(self) -> int: ...

    async def resolve_mobiled_endpoint(self) -> _ResolvedEndpoint | None: ...

    async def disconnect(self) -> None: ...


async def _build_provider(engine: object, user_id: str) -> _MobiledProvider:
    import asyncio

    builder = getattr(engine, "_build_sandbox_service_provider", None)
    if builder is None:
        raise TunnelUnavailable("电脑端还没准备好，打开一次对话后再连")
    return cast(_MobiledProvider, await asyncio.to_thread(builder, user_id))


async def mobiled_request(
    engine: object,
    user_id: str,
    method: str,
    path: str,
    *,
    content: bytes | None = None,
    headers: dict[str, str] | None = None,
) -> httpx.Response:
    """向隧道服务的控制面发一次请求。

    ``path`` 是 mobiled 自己的路径（``/devices``、``/device/status``、``/whep``）。
    """
    endpoint = await resolve_endpoint(engine, user_id)
    request_headers = endpoint.headers()
    if headers:
        request_headers.update(headers)
    url = f"{endpoint.http_base()}{path}"
    try:
        async with internal_async_client(timeout=_CONTROL_TIMEOUT) as client:
            return await client.request(
                method, url, content=content, headers=request_headers
            )
    except httpx.HTTPError as exc:
        logger.warning("手机隧道服务不可达 user=%s path=%s: %s", user_id, path, exc)
        raise TunnelUnavailable("电脑端暂时连不上，稍后重试") from exc


async def open_tunnel(
    engine: object,
    user_id: str,
    *,
    serial: str,
    name: str,
    model: str,
    android_version: str,
) -> tuple[websockets.ClientConnection, bytes]:
    """打开到沙盒隧道服务的 WebSocket，并把手机的身份交给它。

    握手在字节流第一行完成（hello + 一行 JSON 应答），之后整条流就是 smux。
    这里只负责把字节流接起来，不解析 smux——它属于沙盒内那个进程。

    隧道那一侧的凭据用 mobiled 自己的服务 token（``endpoint.token``），手机这一侧
    从头到尾不持有任何用户凭据。
    """
    endpoint = await resolve_endpoint(engine, user_id)
    url = endpoint.http_base().replace("http://", "ws://") + "/tunnel"
    try:
        upstream = await internal_websocket(
            url,
            max_size=None,
            open_timeout=10,
            additional_headers=endpoint.headers(),
        )
        # ``secret`` 必须是 mobiled 自己的服务 token，不是手机的接入密钥：
        # 沙盒侧 hub 用它确认"这个连接来自被授权的 BA"，跟哪台手机无关。
        # send_bytes 而不是 send：mobiled 的 hub 只接受二进制帧（带一字节帧头），
        # 发文本帧会被当成 "bad hello"。这条流后面全是 smux 二进制，本来也不该
        # 混用文本帧。
        await upstream.send(  # noqa: E501 - 见下方注释
            _frame_data(
                tunnel_hello(
                    endpoint.token or "",
                    serial=serial,
                    name=name,
                    model=model,
                    android_version=android_version,
                )
            )
        )
        reply = await asyncio.wait_for(upstream.recv(), timeout=10)
        payload = (
            reply if isinstance(reply, (bytes, bytearray)) else str(reply).encode()
        )
        if not _hello_accepted(bytes(payload)):
            # 具体原因（多半是沙盒里的 mobiled 凭据对不上）进日志；手机上只给
            # 一句能照着做的话——"隧道服务拒绝接入：bad token" 对用户没有意义。
            logger.warning("沙盒拒绝手机隧道接入：%s", _hello_reason(bytes(payload)))
            await upstream.close()
            raise TunnelUnavailable("电脑端还没准备好，打开一次对话后再连")
        return upstream, bytes(payload)
    except TunnelUnavailable:
        raise
    except (OSError, asyncio.TimeoutError, websockets.WebSocketException) as exc:
        logger.warning("连接手机隧道服务失败 user=%s: %s", user_id, exc)
        raise TunnelUnavailable("电脑端暂时连不上，稍后重试") from exc


def _hello_accepted(line: bytes) -> bool:
    import json

    raw = line[1:] if line[:1] == bytes([_FRAME_HEADER]) else line
    try:
        return bool(json.loads(raw.decode("utf-8", errors="replace")).get("ok"))
    except ValueError:
        return False


def _hello_reason(line: bytes) -> str:
    """hub 拒绝接入时给出的原因。

    回复同样带一字节帧头，不剥掉的话 json 解析必然失败，错误就被压成
    "未知原因"——排查时等于没有信息。
    """
    import json

    raw = line[1:] if line[:1] == bytes([_FRAME_HEADER]) else line
    try:
        return str(
            json.loads(raw.decode("utf-8", errors="replace")).get("error") or "未知原因"
        )
    except ValueError:
        return "未知原因"


#: 隧道流的帧头。与 ``mobile_phone_repo._FRAME_DATA`` 同一个约定：mobiled 的
#: hub 只接受带帧头的二进制帧，回复也带。
_FRAME_HEADER = 0


def _frame_data(payload: bytes) -> bytes:
    return bytes([_FRAME_HEADER]) + payload


def tunnel_hello(
    secret: str, *, serial: str, name: str, model: str, android_version: str
) -> bytes:
    """隧道握手行。

    与服务端 ``mobiled/internal/hub/protocol.go`` 的 ``Hello`` 一一对应；
    改字段时两边一起改。
    """
    import json

    return (
        json.dumps(
            {
                "secret": secret,
                "serial": serial,
                "name": name,
                "model": model,
                "android_version": android_version,
            },
            ensure_ascii=False,
        ).encode()
        + b"\n"
    )


#: 供路由层复用的常量，避免两处各写一份端口。
__all__ = [
    "MOBILED_CONTROL_PORT",
    "TunnelEndpoint",
    "TunnelUnavailable",
    "mobiled_request",
    "open_tunnel",
    "resolve_endpoint",
    "tunnel_hello",
]


async def open_screen_stream(
    engine: object, user_id: str, serial: str, *, fmt: str = ""
) -> websockets.ClientConnection:
    """连到沙盒里的画面推流端点。

    单独开一条 WebSocket，不走 REST：帧是持续推送的二进制消息，用请求/响应
    模型取不到。URL 参数只带设备序列号——端口是 mobiled 自己按 serial 算的，
    调用方不需要知道。
    """
    endpoint = await resolve_endpoint(engine, user_id)
    from urllib.parse import quote

    query = f"device={quote(serial, safe='')}"
    # fmt 决定封装：WebCodecs 吃裸流，MSE 要 fMP4。前端按自己的能力选，
    # 这里只负责把选择传下去。
    if fmt:
        query += f"&format={quote(fmt, safe='')}"
    url = f"{endpoint.http_base().replace('http://', 'ws://')}/ws/screen?{query}"
    try:
        return await internal_websocket(
            url,
            max_size=None,
            open_timeout=10,
            additional_headers=endpoint.headers(),
        )
    except (OSError, asyncio.TimeoutError, websockets.WebSocketException) as exc:
        logger.warning("连接画面推流失败 user=%s: %s", user_id, exc)
        raise TunnelUnavailable("画面服务暂时连不上，稍后重试") from exc
