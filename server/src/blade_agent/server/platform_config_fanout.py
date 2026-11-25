"""把平台级运行时配置的生效动作扇到同容器的其他 uvicorn worker。

三处平台级配置——模型配置、沙盒资源限额、联网检索——是同一个模式：存库，然后
把新值装进**本进程**的 Engine 单例。单 worker 部署里这就是全部；多 worker 下另外
那几个进程还拿着自己启动时读到的那一份，而管理页读的是库。于是界面显示"已生效"，
被 nginx 分到其他 worker 的会话却一直按旧配置跑（#1645）。

模型配置这一处不是"延迟生效"而是直接坏掉：管理员新加的 Provider 在其他 worker 上
压根不存在，``Engine.resolve_model_config()`` 找不到它的连接基线就回退到默认服务，
把整串路由 ID（``provider-xxx::model``）当模型名发出去，用户拿到
``404 model_not_found``。

平台配置通过内部 HTTP 转发，只在多 worker 时启用，所以不设
``BLADE_AGENT_PYTHON_WORKERS`` 的部署跑的还是原来那条路径，一个字节都不多发。

两个刻意的选择
--------------

**转发里只带"哪一类配置变了"，不带配置本身。** 库是唯一真源；带上值就多出一份
可能和库不一致的副本，还要为每类配置维护一套序列化。收到的 worker 自己回库里读，
走的是和启动时同一段代码。顺带也避免了把管理员的模型服务凭据往别的进程里送。

**不重试、不抛异常。** 调用方是管理员的保存请求，它已经存库成功了；一个 worker
没收到不该让管理员看到保存失败。失败记日志，管理员再保存一次即可——真正兜底的是
重启后从库里重新加载。
"""

from __future__ import annotations

import logging
import os
import threading
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from collections.abc import Sequence
from typing import Literal, get_args

import httpx
from pydantic import BaseModel, Field

from .http_admission import worker_count
from .internal_http import internal_client
from .session_service_routes import current_service_url_from_env

logger = logging.getLogger(__name__)

RELOAD_PATH = "/internal/platform-config/reload"

PlatformConfigKind = Literal["model", "sandbox_limits", "web_access", "vision"]
PLATFORM_CONFIG_KINDS: frozenset[str] = frozenset(get_args(PlatformConfigKind))


class VisionResetTarget(BaseModel):
    """一对待清除的 endpoint+model 文本-only 标记。

    这不是配置值：接收方只用它调用 ``clear_model_text_only_override``，不能借它
    注入配置。用户保存模型后，处理保存的 worker 之外还有别的 worker 持有自己的
    epoch；不同步清除的话，被分到旧 worker 的会话会继续按旧结论拒图，直到重启。
    """

    base_url: str
    model: str


class PlatformConfigReloadPayload(BaseModel):
    """接收端收到的转发请求。

    白名单就是这个字段的类型：不在其中的类别被 FastAPI 在进 handler 之前挡掉，
    省得在端点里再写一遍，两处也就不会各自漂移。请求体里没有任何配置值——
    值由接收方自己回库里读，所以这个端点无法被用来注入配置。
    """

    kind: PlatformConfigKind
    vision_targets: list[VisionResetTarget] = Field(default_factory=list)

_RELOAD_TIMEOUT_SECONDS = 5.0

_DEFAULT_INTERNAL_PORT = 18020


def _internal_port() -> int:
    """HTTP worker 0 的端口。entrypoint 按 ``port + 2 * i`` 顺序排下去。"""
    raw = (os.environ.get("BLADE_AGENT_INTERNAL_PORT") or "").strip()
    if not raw:
        return _DEFAULT_INTERNAL_PORT
    try:
        value = int(raw)
    except ValueError:
        logger.warning("ignoring non-numeric BLADE_AGENT_INTERNAL_PORT=%r", raw)
        return _DEFAULT_INTERNAL_PORT
    return value if value > 0 else _DEFAULT_INTERNAL_PORT


def fanout_enabled() -> bool:
    """单 worker 部署不转发：没有别的进程，转发只会多一次自己打自己的请求。"""
    return worker_count() > 1


def peer_service_urls() -> list[str]:
    """按 entrypoint 的端口排布列出同容器里除自己之外的 HTTP worker。"""
    port = _internal_port()
    urls = [f"http://127.0.0.1:{port + 2 * index}" for index in range(worker_count())]
    own = current_service_url_from_env()
    return [url for url in urls if url != own]


def publish_reload(
    kind: PlatformConfigKind,
    *,
    vision_targets: Sequence[VisionResetTarget] = (),
) -> None:
    """告诉其他 worker 这一类配置变了，让它们各自回库里重新加载。

    同步实现是有意的：三个调用点都是同步的管理路由，FastAPI 把它们放在线程池里
    跑，所以这里的阻塞 IO 不会压到事件循环上。

    **并发投递，不是逐个等。** 接收方的重新加载可能要去模型服务拉一次目录，慢起来
    就是一整个超时；串行发的话上限是"目标数 × 超时"，16 worker 时逼近 80 秒，
    早就超过 nginx 的上游超时，管理员会看到保存报错——可配置其实已经存进库了。
    并发之后整次扇出的上限回到单个超时。
    """
    if not fanout_enabled():
        return
    targets = peer_service_urls()
    if not targets:
        return
    # trust_env=False：目标是同容器的 loopback 端口。部署里配了 HTTP_PROXY /
    # ALL_PROXY 而没把 127.0.0.1 写进 NO_PROXY 时，httpx 默认会把这些请求送进代理，
    # 代理够不着容器内部端口，于是每一次投递都静默失败，这个修复等于没做。
    # 同 session_route_proxy / session_port_proxy 的内部客户端。
    with internal_client(timeout=_RELOAD_TIMEOUT_SECONDS) as client:
        with ThreadPoolExecutor(max_workers=len(targets)) as pool:
            # httpx.Client 是线程安全的，可以共用一个连接池。
            payload = {"kind": kind}
            if vision_targets:
                payload["vision_targets"] = [
                    target.model_dump() for target in vision_targets
                ]
            for _ in pool.map(lambda url: _deliver(client, url, payload), targets):
                pass


def _deliver(client: httpx.Client, url: str, payload: dict[str, object]) -> None:
    """投一个目标。失败只记日志——见模块开头"不重试、不抛异常"。"""
    try:
        response = client.post(f"{url}{RELOAD_PATH}", json=payload)
    except httpx.HTTPError as exc:
        logger.warning(
            "platform config reload delivery failed: kind=%s target=%s error=%s",
            payload.get("kind"),
            url,
            exc,
        )
        return
    if response.status_code != 200:
        logger.warning(
            "platform config reload rejected: kind=%s target=%s status=%s",
            payload.get("kind"),
            url,
            response.status_code,
        )


_RELOAD_LOCKS: dict[str, threading.Lock] = {
    kind: threading.Lock() for kind in PLATFORM_CONFIG_KINDS
}


@contextmanager
def config_apply_lock(kind: PlatformConfigKind) -> Iterator[None]:
    """本进程里"装这类配置"的临界区。

    管理员保存路径也要用它——见上面的注释。临界区只覆盖"读/算 + 装进 Engine +
    存库"，**不要**把扇出投递圈进来：那一段最长是一个超时，圈进来会把本 worker
    的锁一起占住，白白挡下别人发来的重载。
    """
    lock = _RELOAD_LOCKS.get(kind)
    if lock is None:
        raise ValueError(f"unknown platform config kind: {kind}")
    with lock:
        yield


def apply_reload(
    kind: PlatformConfigKind,
    *,
    vision_targets: Sequence[VisionResetTarget] = (),
) -> None:
    """在本进程重新加载一类配置并装进 Engine。

    收到之后不再往外转：源头那一跳已经发给了全部 worker，再转一次会放大成 N²。
    """
    with config_apply_lock(kind):
        if kind == "model":
            _reload_model_config()
        elif kind == "sandbox_limits":
            _reload_sandbox_limits()
        elif kind == "vision":
            _apply_vision_resets(vision_targets)
        else:
            _reload_web_access()


def _apply_vision_resets(targets: Sequence[VisionResetTarget]) -> None:
    """清除本 worker 对这几对 endpoint+model 的文本-only 标记。"""
    from blade_agent.host.llm.model_capabilities import clear_model_text_only_override

    for target in targets:
        clear_model_text_only_override(target.base_url, target.model)


def _reload_model_config() -> None:
    from blade_agent.host.llm.model_capabilities import (
        clear_model_capability_overrides,
    )

    from . import deps
    from .model_runtime import apply_runtime_model_settings

    clear_model_capability_overrides()
    settings = deps.get_runtime_model_config_store().load_settings(
        deps.get_startup_model_config()
    )
    catalog = deps.get_model_catalog_service().get(settings, force_refresh=True)
    applied_default = apply_runtime_model_settings(deps.get_engine(), settings, catalog)
    if not applied_default:
        logger.warning(
            "platform config reload applied no model profile: "
            "catalog has %d model(s), keeping the existing profiles",
            len(catalog.models),
        )


def _reload_sandbox_limits() -> None:
    """Nothing to apply in-process.

    The admission limit is consumed by the Go runner, which rereads it from the
    preference store on each run start. Python keeps no copy, so a reload has no
    state to refresh; the broadcast stays so the kind keeps its meaning.
    """


def _reload_web_access() -> None:
    from . import deps

    deps.get_engine().apply_web_access_config(deps.get_web_access_store().load())
