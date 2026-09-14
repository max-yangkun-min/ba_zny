"""把平台级运行时配置的生效动作扇到同容器的其他 uvicorn worker。

三处平台级配置——模型配置、沙盒资源限额、联网检索——是同一个模式：存库，然后
把新值装进**本进程**的 Engine 单例。单 worker 部署里这就是全部；多 worker 下另外
那几个进程还拿着自己启动时读到的那一份，而管理页读的是库。于是界面显示"已生效"，
被 nginx 分到其他 worker 的会话却一直按旧配置跑（#1645）。

模型配置这一处不是"延迟生效"而是直接坏掉：管理员新加的 Provider 在其他 worker 上
压根不存在，``Engine.resolve_model_config()`` 找不到它的连接基线就回退到默认服务，
把整串路由 ID（``provider-xxx::model``）当模型名发出去，用户拿到
``404 model_not_found``。

形状照抄 ``room_fanout.py``：应用层转发，加一个明确的"需不需要"门控，所以不设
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
from typing import Literal, get_args

import httpx
from pydantic import BaseModel

from .http_admission import worker_count
from .internal_http import internal_client
from .session_service_routes import current_service_url_from_env

logger = logging.getLogger(__name__)

# 接收端。nginx 对 /internal/ 一律 404（docker/runtime/nginx.conf.template），
# 所以只有容器内到得了这里。同一个值在 http_admission 里还有一份
# （PLATFORM_CONFIG_RELOAD_PATH），那边用它把这条路径排除出用户请求配额。
RELOAD_PATH = "/internal/platform-config/reload"

# 能被转发的配置类别。handler 会照着它去调 Engine 的 apply_*，
# 不设白名单就等于开放了一个"让任意进程重放任意配置"的入口。
PlatformConfigKind = Literal["model", "sandbox_limits", "web_access"]
PLATFORM_CONFIG_KINDS: frozenset[str] = frozenset(get_args(PlatformConfigKind))


class PlatformConfigReloadPayload(BaseModel):
    """接收端收到的转发请求。

    白名单就是这个字段的类型：不在其中的类别被 FastAPI 在进 handler 之前挡掉，
    省得在端点里再写一遍，两处也就不会各自漂移。请求体里没有任何配置值——
    值由接收方自己回库里读，所以这个端点无法被用来注入配置。
    """

    kind: PlatformConfigKind

# 管理员保存是低频动作，但请求还堵在这里等，所以超时要短：
# 一个死掉的 worker 不能把管理页拖成转圈。这是**单个**目标的上限，
# 全部目标并发投递，所以整次扇出的耗时也就是这个数量级（见 publish_reload）。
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
    """同容器里除自己之外的每个 worker。

    地址不查登记表，直接按 entrypoint 的排布算：HTTP worker 是
    ``internal_port + 2 * i``，daemon worker 的地址由 entrypoint 通过
    ``BLADE_AGENT_DAEMON_WORKER_URL`` 交给它们。登记表只记录"订阅了某房间的
    worker"，而配置要送到**每一个** worker，这两件事不是一回事。

    自己被排除掉靠的是 env 本身：HTTP worker 认得自己的
    ``BLADE_AGENT_SERVICE_URL``；daemon worker 这两个变量都没有，
    而它的端口也不在 HTTP worker 的序列里，所以同样不会发给自己。
    """
    port = _internal_port()
    urls = [f"http://127.0.0.1:{port + 2 * index}" for index in range(worker_count())]
    daemon_url = (os.environ.get("BLADE_AGENT_DAEMON_WORKER_URL") or "").strip()
    if daemon_url:
        urls.append(daemon_url.rstrip("/"))
    own = current_service_url_from_env()
    return [url for url in urls if url != own]


def publish_reload(kind: PlatformConfigKind) -> None:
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
            for _ in pool.map(lambda url: _deliver(client, url, kind), targets):
                pass


def _deliver(client: httpx.Client, url: str, kind: PlatformConfigKind) -> None:
    """投一个目标。失败只记日志——见模块开头"不重试、不抛异常"。"""
    try:
        response = client.post(f"{url}{RELOAD_PATH}", json={"kind": kind})
    except httpx.HTTPError as exc:
        # 包括 worker 正在重启时的 connection refused。
        logger.warning(
            "platform config reload delivery failed: kind=%s target=%s error=%s",
            kind,
            url,
            exc,
        )
        return
    if response.status_code != 200:
        logger.warning(
            "platform config reload rejected: kind=%s target=%s status=%s",
            kind,
            url,
            response.status_code,
        )


# 每类配置一把进程内锁。**本进程里所有会改动这类配置的路径都要拿它**：收到的
# 重载，以及管理员落在本 worker 上的保存。
#
# 不加锁时两条路径互相错序都会留下同一种后果——Engine 上装的比库里旧，而且没有
# 任何后续动作会来纠正它（管理员那次保存的扇出不发给本 worker 自己）：
#
# - 两次重载并发：先开始的读到旧快照后卡在目录刷新上，后开始的读到新快照并先装好，
#   等前一次回来把**旧**快照装在了新的后面。
# - 重载撞上本地保存：重载读到旧快照卡住，其间管理员在本 worker 保存并存库了新的，
#   重载回来又把旧的装了上去。
#
# 拿了锁之后，后进入的那次一定在前一次装完之后才去读库（重载的读也在锁内），
# 读到的必然更新。
#
# 用 threading.Lock 是对的：保护的是**本进程**的 Engine 单例，不是跨进程共享资源。
# 跨 worker 的一致性由这套扇出保证，本来就不靠锁。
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


def apply_reload(kind: PlatformConfigKind) -> None:
    """在本进程重新加载一类配置并装进 Engine。

    收到之后不再往外转：源头那一跳已经发给了全部 worker，再转一次会放大成 N²。
    """
    with config_apply_lock(kind):
        if kind == "model":
            _reload_model_config()
        elif kind == "sandbox_limits":
            _reload_sandbox_limits()
        else:
            _reload_web_access()


def _reload_model_config() -> None:
    from blade_agent.host.llm.model_capabilities import (
        clear_model_capability_overrides,
    )

    from . import deps
    from .model_runtime import apply_runtime_model_settings

    # 和 _save_and_apply() 的第一步一致。模型被运行期拒图之后会在进程内留一个
    # text-only 标记，管理员改完配置只清掉了处理请求那个 worker 的；不在这里
    # 一并清掉的话，其余 worker 会继续按旧结论拒图——而重新装 profile 不会顺带
    # 清除它（apply_discovered_model_capabilities 只清"由无到有"的能力跃迁）。
    clear_model_capability_overrides()
    settings = deps.get_runtime_model_config_store().load_settings(
        deps.get_startup_model_config()
    )
    # 和启动时同一条路径：匿名强制刷新目录。按用户令牌鉴权的 Provider 在这里
    # 只能拿到匿名清单，这也正是启动时的情形——凭据不跨进程传，而且那种 Provider
    # 的目录本来就按凭据指纹隔离（租户隔离不变量），把管理员那份搬给别的 worker
    # 等于让一个人的目录变成全局目录。
    catalog = deps.get_model_catalog_service().get(settings, force_refresh=True)
    applied_default = apply_runtime_model_settings(deps.get_engine(), settings, catalog)
    if not applied_default:
        # 目录里没有可用模型，profile 原样保留（等同重启后的结果）。这个 worker
        # 现在可能和保存那台不一致，而且不会自愈——必须留下痕迹，不能静默。
        # 常见原因：模型服务暂时不可达；或者 Provider 的模型清单要带用户令牌才读
        # 得到，而这里是匿名的。
        logger.warning(
            "platform config reload applied no model profile: "
            "catalog has %d model(s), keeping the existing profiles",
            len(catalog.models),
        )


def _reload_sandbox_limits() -> None:
    from . import deps

    deps.get_engine().apply_sandbox_limits(
        deps.get_runtime_sandbox_limits_store().load_limits()
    )


def _reload_web_access() -> None:
    from . import deps

    deps.get_engine().apply_web_access_config(deps.get_web_access_store().load())
