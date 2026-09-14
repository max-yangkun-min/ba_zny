"""容器内 worker / 进程之间互相调用时用的 HTTP 与 WebSocket 客户端。

这些请求的目标全是 loopback——127.0.0.1 上的另一个 uvicorn，或同宿主机上沙盒
暴露的端口——**永远不该走部署里为"访问外网"配的代理**。

httpx 默认 ``trust_env=True``，会读 ``HTTP_PROXY`` / ``HTTPS_PROXY`` /
``ALL_PROXY``。部署配了代理而 ``NO_PROXY`` 里没有 ``127.0.0.1`` 时，这些请求会被
送进一个够不着容器内部端口的代理，于是整条转发链路**静默失效**：房间消息跨 worker
丢失、电脑恒显示离线、平台配置改完其他 worker 不同步——日志里都只有一行 warning，
功能上看起来就是"偶尔不生效"。

``websockets`` 也一样：15 起 ``connect(proxy=...)`` 默认是 ``True``，含义就是"按环境
变量自动选代理"。HTTP 那半修好而 WebSocket 这半没修的话，表现会更难查——普通请求通了，
只有长连接连不上。

``urllib.request.urlopen`` 是第三个：它的默认 opener 带一个读环境变量的
``ProxyHandler``。端口探活走的就是它，被代理劫持之后本机跑着的应用会被报成"不可达"。

这两个默认加起来已经漏过十来处（#2711），所以把入口收敛到这里：容器内的调用一律用
下面这几个构造函数，不要再直接写 ``httpx.AsyncClient(...)`` / ``websockets.connect(...)``
/ ``urllib.request.urlopen(...)``。
``tests/test_internal_http.py`` 对整个 server 包做反向扫描，只有明确列在"发往外部"
清单里的模块才允许直接构造。

**反过来也要分清**：真正发往外部服务的请求（能力中心、模型服务、技能仓库……）应该
继续尊重部署配置的代理，那些地方不要用这里的构造函数。判据是"目标在不在这台机器
里"，不是"这段代码在不在 server 包里"。
"""

from __future__ import annotations

import urllib.request
from typing import Any

import httpx
import websockets


def internal_async_client(**overrides: Any) -> httpx.AsyncClient:
    """异步客户端，用于容器内的 loopback 调用。

    ``overrides`` 原样透传给 ``httpx.AsyncClient``，所以超时、连接池上限、
    证书校验（沙盒端口代理需要 ``verify=False``）仍由各调用方自己定。
    """
    return httpx.AsyncClient(**_internal_defaults(overrides))


def internal_client(**overrides: Any) -> httpx.Client:
    """同步客户端。用在跑在线程池里的同步路径上（见 platform_config_fanout）。"""
    return httpx.Client(**_internal_defaults(overrides))


def internal_websocket(uri: str, **overrides: Any):
    """``websockets.connect`` 的内部版：关掉按环境变量选代理。

    ``proxy=None`` 才是"直连"，默认的 ``True`` 是"读 HTTP_PROXY/HTTPS_PROXY 自动选"。
    """
    return websockets.connect(uri, **{"proxy": None, **overrides})


#: 不查环境代理的 opener。``ProxyHandler({})`` 的空字典就是"一个代理都不用"，
#: 而默认 opener 里那个 ``ProxyHandler()`` 会去读 HTTP_PROXY。
#: 重定向处理保持 ``build_opener`` 的默认：探活看的是最终状态码，改掉会让
#: 原本 302 到健康页的应用被判成不可达。
_NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def internal_urlopen(request: urllib.request.Request, *, timeout: float):
    """``urllib.request.urlopen`` 的内部版：不查环境代理。

    探活这类同步阻塞调用留在 urllib 上（换成 httpx 会连带改变重定向与异常语义），
    只把代理这一项掰正。调用方必须跑在线程池里——它是阻塞的。
    """
    return _NO_PROXY_OPENER.open(request, timeout=timeout)


def _internal_defaults(overrides: dict[str, Any]) -> dict[str, Any]:
    # follow_redirects 一并关掉：内部端点不会重定向，跟随只会在配错时把请求
    # 带去一个没人预期的地方，而且让失败更难看懂。
    return {"trust_env": False, "follow_redirects": False, **overrides}
