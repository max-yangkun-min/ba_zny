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

包在整个 ASGI 应用最外层而不是 FastAPI 的 add_middleware,让 WebSocket 路由也经过它。
``/socket.io/`` 现在由 Go 网关承载,对应规则在 Go ``WithoutAppDomainCookies``,这里的测试不覆盖它。

规则三(与 Go ``WithoutAppDomainCookies`` 一致):**浏览器标记为跨站或同站
(``Sec-Fetch-Site`` 为 ``cross-site``/``same-site``)的请求也剥 cookie,只有 GET/HEAD 导航
例外。** 平台自己的页面都是同源请求;跨域接入方(SDK 嵌入、扩展)都带 Bearer。不剥的话,
``SameSite=None`` 的部署里沙箱 MCP App 页面或任意网站都能借 cookie 调平台接口。跨站表单
POST 也算导航,同样要剥;GET/HEAD 导航保留,登录回调不受影响。

这是跨用户隔离的平台不变量,所以放在服务端强制,而不是靠提示词。
"""

from __future__ import annotations

from starlette.datastructures import Headers
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from blade_agent.host.app_domain import is_app_address

_AUTH_PREFIX = "/api/auth/"
_APP_HOST_AUTH_ALLOW = frozenset(
    {"/api/auth/login", "/api/auth/oauth/casdoor/callback", "/api/auth/logout"}
)


def is_app_origin_to_platform(headers: Headers) -> bool:
    origin = headers.get("origin")
    if not origin or not is_app_address(origin):
        return False
    return not is_app_address(headers.get("host", ""))


def is_cross_site_subresource(
    headers: Headers, method: str, *, websocket: bool = False
) -> bool:
    # Chrome 的 WebSocket 握手不带 Fetch Metadata,改看 Origin:沙箱 iframe 等不透明来源
    # 为 "null",平台自己的页面永远不是。不比较 Origin 与 Host:改写 Host 的代理会误伤平台自己的 WS。
    if websocket and headers.get("origin") == "null":
        return True
    site = (headers.get("sec-fetch-site") or "").lower()
    if site not in {"cross-site", "same-site"}:
        return False
    navigate = (headers.get("sec-fetch-mode") or "").lower() == "navigate"
    return not navigate or method not in {"GET", "HEAD"}


def is_forbidden_auth_path_on_app_host(headers: Headers, path: str) -> bool:
    if not path.startswith(_AUTH_PREFIX) or path in _APP_HOST_AUTH_ALLOW:
        return False
    return is_app_address(headers.get("host", ""))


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
        if is_app_origin_to_platform(headers) or is_cross_site_subresource(
            headers, scope.get("method", "GET"), websocket=scope["type"] == "websocket"
        ):
            scope = dict(scope)
            scope["headers"] = [
                (name, value)
                for name, value in scope["headers"]
                if name.lower() != b"cookie"
            ]
        await self.app(scope, receive, send)
