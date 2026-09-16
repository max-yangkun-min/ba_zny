"""容器内 loopback 调用不走环境代理。

见 #2711。这条默认漏掉**不会报错**：请求被送进一个够不着容器内部端口的代理，
整条链路静默失效，日志里只有一行 warning。已经这么漏过十来处了，所以这里不光
测行为，更要挡住"下一处"。

守卫是**反向**的：扫整个 server 包，默认不允许直接构造客户端，只有明确列在
`OUTBOUND_MODULES`（目标在这台机器之外，应当尊重部署配置的代理）里的模块例外。
正向的"待检查模块清单"救不了这件事——第一版就是那么写的，而 `session_browser`
`session_app_mirror` `sessions` 根本不在清单里，测试照样绿。
"""

from __future__ import annotations

import re
import ssl
import urllib.request
from pathlib import Path

import httpx
import pytest

import blade_agent.server as server_package
from blade_agent.server.internal_http import (
    internal_async_client,
    internal_client,
    internal_urlopen,
    internal_websocket,
)

SERVER_ROOT = Path(server_package.__file__).resolve().parent.parent

#: 目标在这台机器之外的模块：能力中心、模型服务、技能仓库、OAuth、ASR……
#: 它们**应该**继续尊重部署配置的代理，所以允许自己构造客户端。
#: 判据是"目标在不在这台机器里"，不是"这段代码在不在 server 包里"。
OUTBOUND_MODULES = frozenset(
    {
        "server/deps.py",
        "server/auth_setup.py",
        "server/asr/qwen.py",
        "server/asr/volcengine.py",
        "server/routes/registry.py",
        "server/routes/hub_kb.py",
        "server/routes/resources.py",
        "server/routes/skill_data.py",
        "server/routes/prod_workspaces.py",
        "server/routes/_app_dev_templates.py",
        "services/blade_os_client.py",
        "services/license_client.py",
        "services/multica.py",
        "services/env_checks/_common.py",
    }
)

#: 工厂自己当然要直接构造。
FACTORY_MODULE = "server/internal_http.py"

_RAW_HTTP_CLIENT = re.compile(r"httpx\.(Async)?Client\(")
_RAW_WEBSOCKET = re.compile(r"websockets\.connect\(")
# urllib 的默认 opener 也带一个读环境变量的 ProxyHandler。
# 负向前瞻放过 internal_urlopen 自己。
_RAW_URLOPEN = re.compile(r"(?<!internal_)\burlopen\(")
_RAW_CLIENTS = (_RAW_HTTP_CLIENT, _RAW_WEBSOCKET, _RAW_URLOPEN)


def _python_sources() -> list[Path]:
    return sorted(path for path in SERVER_ROOT.rglob("*.py") if path.is_file())


def _relative(path: Path) -> str:
    return path.relative_to(SERVER_ROOT).as_posix()


def _code_without_comments(path: Path) -> str:
    """整行注释不算违规——把约定写进注释是好事，不该被扫成问题。"""
    return "\n".join(
        line
        for line in path.read_text(encoding="utf-8").splitlines()
        if not line.lstrip().startswith("#")
    )


@pytest.mark.parametrize("factory", [internal_async_client, internal_client])
def test_internal_clients_ignore_environment_proxies(factory) -> None:
    """httpx 默认 trust_env=True，会读 HTTP_PROXY / ALL_PROXY。"""
    client = factory()
    try:
        assert client.trust_env is False
        assert client.follow_redirects is False
    finally:
        if isinstance(client, httpx.Client):
            client.close()


def test_internal_websocket_does_not_discover_a_proxy() -> None:
    """websockets 15 起 connect(proxy=True) 是默认值，含义是按环境变量自动选。

    HTTP 那半修好而 WebSocket 这半没修的话更难查：普通请求通了，只有长连接连不上。
    """
    connector = internal_websocket("ws://127.0.0.1:9/path")

    assert connector.proxy is None


def test_internal_urlopen_does_not_consult_environment_proxies(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """urllib 的默认 opener 带一个读 HTTP_PROXY 的 ProxyHandler。

    端口探活走的就是它：被代理劫持之后，本机跑着的应用会被报成"不可达"。
    """
    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:9")
    opener = internal_urlopen.__globals__["_NO_PROXY_OPENER"]

    def picks_up_a_proxy(director) -> bool:
        return any(
            isinstance(handler, urllib.request.ProxyHandler) and handler.proxies
            for handler in director.handlers
        )

    # 先确认这个测试不是空转：默认 opener 确实会把 HTTP_PROXY 收进来。
    assert picks_up_a_proxy(urllib.request.build_opener()) is True
    assert picks_up_a_proxy(opener) is False


@pytest.mark.parametrize("factory", [internal_async_client, internal_client])
def test_internal_clients_reuse_one_verify_context(
    factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    """构造客户端不得重新解析系统 CA bundle。

    httpx 默认每构造一个客户端就调一次 ``ssl.create_default_context()``，那一步
    要把整个 CA bundle 读进来解析（实测 224KB / 13.85ms）。内部调用是每请求现建
    现关的 async 路径，于是这 13.85ms 直接落在事件循环上——而目标全是回环明文
    HTTP，建出来的上下文一次都用不上（#2785）。

    退回去不会报错，只会让事件循环重新变慢，所以这里盯住"一次都不许再建"。
    """
    calls = 0
    real = ssl.create_default_context

    def counting(*args, **kwargs):
        nonlocal calls
        calls += 1
        return real(*args, **kwargs)

    monkeypatch.setattr(ssl, "create_default_context", counting)
    client = factory()
    try:
        assert calls == 0
    finally:
        if isinstance(client, httpx.Client):
            client.close()


def test_callers_can_still_set_their_own_transport_options() -> None:
    """超时、连接池、证书校验仍归各调用方——沙盒端口代理要 verify=False。"""
    client = internal_async_client(
        timeout=httpx.Timeout(3.0),
        limits=httpx.Limits(max_connections=7),
        verify=False,
    )

    assert client.timeout.connect == 3.0
    assert client.trust_env is False


def test_no_module_builds_its_own_client_without_being_listed() -> None:
    """默认不允许直接构造；发往外部的模块必须显式登记。

    新增一个转发面时会在这里红掉，作者必须表态：目标在本机（改用工厂），
    还是发往外部（加进 OUTBOUND_MODULES）。忘了这件事不会有别的提示。
    """
    offenders: list[str] = []
    for path in _python_sources():
        name = _relative(path)
        if name == FACTORY_MODULE or name in OUTBOUND_MODULES:
            continue
        source = _code_without_comments(path)
        if any(pattern.search(source) for pattern in _RAW_CLIENTS):
            offenders.append(name)

    assert offenders == [], (
        "这些模块直接构造了 httpx / websockets / urllib 客户端："
        + "、".join(offenders)
        + "。目标在本机就改用 internal_http 的工厂；发往外部服务就加进 OUTBOUND_MODULES。"
    )


def test_outbound_list_has_no_stale_entries() -> None:
    """清单里的模块必须真的还在直接构造，否则就是过期条目。

    留着过期条目等于给未来的疏漏留了个现成的豁免。
    """
    stale: list[str] = []
    for name in sorted(OUTBOUND_MODULES):
        path = SERVER_ROOT / name
        if not path.exists():
            stale.append(f"{name}（文件已不存在）")
            continue
        source = _code_without_comments(path)
        if not any(pattern.search(source) for pattern in _RAW_CLIENTS):
            stale.append(f"{name}（已不再直接构造）")

    assert stale == [], "OUTBOUND_MODULES 有过期条目：" + "、".join(stale)
