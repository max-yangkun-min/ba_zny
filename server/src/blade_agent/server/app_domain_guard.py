"""不让"用户产出的应用页面"拿平台 cookie 调平台接口。

沙盒预览和已发布应用跑在 ``*.<BLADE_APP_DOMAIN>`` 子域上,它们和 agent 主站往往是同一个
可注册域,甚至就是同一个域下的兄弟子域(比如 ``3000-s1-test.bladeai.com.cn`` 与
``agent.bladeai.com.cn``)。浏览器把这类请求算作 same-site:``SameSite=Lax`` 的登录 cookie
照发,而 CORS 中间件又对带 cookie 的请求原样反射 Origin——于是应用里的一段 JS 就能以当前
用户身份读写 agent API。

两条规则都以 ``is_app_host`` 为准,而它认的是**应用地址的形态**(沙盒 ``…-test``、已发布
``…-{short_id}``),不是"挂在应用域下面就算"。所以 ``agent`` / ``hub`` / ``os`` / ``oauth``
这些固定服务子域和应用共用一个域时仍然是平台站,登录接口不会被规则二 403 掉。

规则一:**Origin 是应用子域、而请求目标 Host 不是应用子域,就把 Cookie 头剥掉。**
不是 403——用 SDK 接入的应用(``connect-blade-agent-frontend``)本来就在应用子域上用
``Authorization: Bearer`` 调平台,那是正当路径,必须放行;剥掉 cookie 之后它们只剩这一条路。
应用页面访问它自己那个子域(经 nginx 转到 ``/proxy`` ``/app-proxy`` ``/api/auth``)时 Host 也是
应用子域,不受影响;没有 Origin 的普通导航、平台自己各站之间的调用同样不受影响。

规则二:**Host 是应用子域时,``/api/auth/`` 下只放行子域登录用得到的那几个路径。** nginx 把
应用子域的 ``/api/auth/`` 整个前缀转给平台(子域自己登录用),应用 JS 同源就能打到
``/api/auth/sdk/authorize``,拿子域 cookie 静默走完授权页换出用户的 PAT。登录、回调、登出之外
的一律 403。

套在 Socket.IO 外面而不是 FastAPI 的 add_middleware:``/socket.io/`` 由 ``socketio.ASGIApp``
直接分发、不经过 FastAPI 中间件,而它的 connect 同样接受 cookie 登录态。

这是跨用户隔离的平台不变量,所以放在服务端强制,而不是靠提示词。
"""

from __future__ import annotations

from starlette.datastructures import Headers
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from blade_agent.host.app_domain import host_from_header, is_app_host

_AUTH_PREFIX = "/api/auth/"
# 应用子域自己登录需要的路径(blade_auth_client 的 login / casdoor 回调 / logout);
# /api/auth/sdk/* 、/me、/refresh 等都不在其列。
_APP_HOST_AUTH_ALLOW = frozenset(
    {"/api/auth/login", "/api/auth/oauth/casdoor/callback", "/api/auth/logout"}
)


def is_app_origin_to_platform(headers: Headers) -> bool:
    origin = headers.get("origin")
    if not origin or not is_app_host(host_from_header(origin)):
        return False
    return not is_app_host(host_from_header(headers.get("host", "")))


def is_forbidden_auth_path_on_app_host(headers: Headers, path: str) -> bool:
    if not path.startswith(_AUTH_PREFIX) or path in _APP_HOST_AUTH_ALLOW:
        return False
    return is_app_host(host_from_header(headers.get("host", "")))


class AppDomainOriginGuard:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] not in {"http", "websocket"}:
            await self.app(scope, receive, send)
            return
        headers = Headers(scope=scope)
        if scope["type"] == "http" and is_forbidden_auth_path_on_app_host(
            headers, scope.get("path", "")
        ):
            response = JSONResponse(
                status_code=403, content={"detail": "应用子域上不提供此接口"}
            )
            await response(scope, receive, send)
            return
        if is_app_origin_to_platform(headers):
            scope = dict(scope)
            scope["headers"] = [
                (name, value)
                for name, value in scope["headers"]
                if name.lower() != b"cookie"
            ]
        await self.app(scope, receive, send)
