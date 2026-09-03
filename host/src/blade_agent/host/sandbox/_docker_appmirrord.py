"""在沙盒内注入并启动 blade-appmirrord（通用 GUI 软件镜像服务）+ computer CLI。

跟 blade-browserd 同机制：产物随后端注入沙盒。跟 browserd 不同的是**无条件执行**，
不受任何配置开关控制——见
docs/specs/260721-generic-gui-app-mirror/requirements-wp2-wp3.md 需求 2：无条件
注入对齐 CLAUDE.md「避免新增环境变量，部分既有部署无法人工调整配置」的原则，也
对齐 _install_sandbox_cli_assets/install_agent_home 这类无条件执行的既有注入步骤。

「无条件」只是说没有环境变量开关，不是说对所有 sandbox_type 都跑——下面
_ensure_appmirrord/_ensure_appmirrord_alive 仍然只对 default 类型沙盒生效
（sandbox_type != "default" 直接跳过），跟 browserd 现有的 default-only 限定
一致。docker_container_create.py 里给 APPMIRRORD_PORT 发布宿主端口那一步要
同步守住这条限定，否则每个 skill 专用容器都会白占一个端口（真实复现过的坑）。

appmirrord 监听容器内 :9224（不映射宿主、不占端口池以外的行为），由后端 WS 代理
经容器 IP 访问，接入模式同 browserd。
"""

from __future__ import annotations

import hashlib
import io
import logging
import os
import secrets
import tarfile
import tempfile
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any

import httpx

from ._docker_provider_utils import (
    resolve_appmirrord_binary,
    resolve_computer_cli_binary,
    safe_endpoint_file_key,
)
from ._docker_stats import docker_operation_source

if TYPE_CHECKING:
    import docker.models.containers

logger = logging.getLogger(__name__)

APPMIRRORD_CONTAINER_PATH = "/usr/local/bin/blade-appmirrord"
APPMIRRORD_PORT = 9224
APPMIRRORD_LOG_PATH = "/tmp/blade-appmirrord.log"
#: 注册 per-session token 的接口路径，跟 appmirrord/auth.go 的
#: registerSessionTokenPath 常量保持一致。
REGISTER_SESSION_TOKEN_PATH = "/internal/register-session-token"
#: 宿主侧访问 appmirrord 发布端口的地址，约定与 session_app_mirror.py 的
#: _PROXY_HOST 一致。
_PROXY_HOST = os.environ.get("BLADE_APPMIRRORD_PROXY_HOST", "127.0.0.1")
#: 缓存命中快路径上 appmirrord 存活探测的结果缓存时长（秒），同 browserd 的做法。
APPMIRRORD_ALIVE_TTL_SEC = 60.0
#: ensure_appmirrord_session_token 注册失败后的重试冷却时长（秒）。这个函数是
#: 从 bash.py/skill.py 等异步工具执行路径里被同步调用的（EnvResolver 协议本身
#: 是同步的，改成 async 要牵动 core 的协议签名和所有实现方，不在这次改动范围
#: 内），内部的 httpx.post 会真实阻塞共享的 asyncio 事件循环，直到 2 秒超时。
#: 不缓存失败结果的话，appmirrord 还没就绪那段窗口内每一次工具调用都会重新
#: 触发一次同样的阻塞请求（Codex review 指出）。这个冷却时长比 ALIVE_TTL_SEC
#: 短，是为了 appmirrord 一旦就绪就能较快恢复注册，不用等一整分钟。
APPMIRRORD_TOKEN_REGISTER_FAILURE_TTL_SEC = 15.0
#: 沙盒内落盘的二进制内容摘要，供 _start_appmirrord_process 判断"这次要注入的
#: 二进制跟容器里已经在跑的是不是同一份"——见该函数头注释。
APPMIRRORD_BINARY_DIGEST_CONTAINER_PATH = "/usr/local/bin/.blade-appmirrord.sha256"


def user_port_key(user_id: str) -> str:
    """按用户命名的端口文件键（"user-" 前缀避免与 sid 撞）。持久沙盒按用户复用、
    多会话共享同一个 appmirrord，端口文件须按用户可寻址。"""
    return f"user-{user_id}"


def appmirrord_port_file(session_id: str) -> Path:
    """appmirrord 宿主端口的落盘路径——**宿主侧** /tmp，不挂进沙盒（沙盒无法篡改）。

    约定与 browserd_port_file 一致，只是换了个子目录，避免两套端口文件互相覆盖。
    """
    safe = safe_endpoint_file_key(session_id)
    base = Path(tempfile.gettempdir()) / "blade-appmirrord-ports"
    base.mkdir(parents=True, exist_ok=True)
    return base / f"{safe}.port"


def appmirrord_token_file(session_id: str) -> Path:
    """appmirrord 鉴权 token 的宿主侧落盘路径（与端口文件同目录、同键名规则）。"""
    return appmirrord_port_file(session_id).with_suffix(".token")


def appmirrord_session_token_file(session_id: str) -> Path:
    """per-session token 的宿主侧落盘路径（与端口/全局 token 文件同目录、同键名
    规则）。持久化是为了扛住宿主**服务端进程**重启：_session_tokens 只是进程内
    缓存，服务端重启后这份缓存清空，但服务端重启不代表 appmirrord 进程本身
    也跟着重启（常见场景——appmirrord 在沙盒容器里独立常驻）。appmirrord
    内存里的登记表这时还留着重启前的旧 token，registerSessionToken 会因为
    "已登记过不同的值"拒绝任何新生成的 token（409），会话就此永久不可用，
    直到 appmirrord 自己也重启（Codex review 指出）。落盘内容带上当时的
    host_port（格式 "{host_port}:{token}"），读回来时要求端口一致才复用——
    端口变了说明 appmirrord 实例也换了（容器重建），旧文件天然作废。
    """
    return appmirrord_port_file(session_id).with_suffix(".session-token")


def _read_session_token_file(session_id: str) -> tuple[int, str] | None:
    try:
        raw = appmirrord_session_token_file(session_id).read_text().strip()
    except OSError:
        return None
    host_port_str, sep, token = raw.partition(":")
    if not sep or not host_port_str.isdigit() or not token:
        return None
    return int(host_port_str), token


def _write_session_token_file(session_id: str, host_port: int, token: str) -> None:
    path = appmirrord_session_token_file(session_id)
    path.write_text(f"{host_port}:{token}")
    path.chmod(0o600)


def _delete_session_token_file(session_id: str) -> None:
    appmirrord_session_token_file(session_id).unlink(missing_ok=True)


def _read_port_file(key: str) -> int | None:
    try:
        port = int(appmirrord_port_file(key).read_text().strip())
        return port if port > 0 else None
    except (OSError, ValueError):
        return None


def _read_token_file(key: str) -> str | None:
    try:
        token = appmirrord_token_file(key).read_text().strip()
        return token or None
    except OSError:
        return None


def read_appmirrord_token(session_id: str, user_id: str | None = None) -> str | None:
    """读取 appmirrord 鉴权 token（后端代理用），读取优先级与端口一致（用户键优先）。"""
    token = _read_token_file(user_port_key(user_id)) if user_id else None
    if token is None:
        token = _read_token_file(session_id)
    return token


def read_appmirrord_host_port(
    session_id: str, user_id: str | None = None
) -> int | None:
    """读取 appmirrord 的宿主端口（后端代理用）。优先按用户读，理由同 read_browserd_host_port。"""
    port = _read_port_file(user_port_key(user_id)) if user_id else None
    if port is None:
        port = _read_port_file(session_id)
    return port


#: (host_port, session_id) -> 已经成功注册进 appmirrord 的 per-session
#: token。进程内缓存，appmirrord 自愈重启（不影响宿主自己的进程、也不影响
#: host_port——同一个容器重启的是容器内的 appmirrord 进程，端口映射不变）
#: 会让它持有的登记表清空，这份缓存不会自动跟着失效——靠 _ensure_appmirrord_
#: alive 探活时顺带比对 boot_id（见该方法内注释）主动清掉同一个 host_port
#: 下的缓存条目。key 带上 host_port（不只是 session_id）另外顺手解决了持久
#: 沙盒容器被整个销毁重建的场景（Codex review 指出）：容器重建后 Docker会
#: 重新分配一个新的宿主端口（docker_container_create.py 里这个端口是动态
#: 分配的，不是固定值），host_port 变了，旧的缓存条目天然对不上、查不到，
#: 不需要额外的失效动作。
_session_tokens: dict[tuple[int, str], str] = {}

#: (host_port, session_id) -> 下一次允许重试注册的 time.monotonic() 时间点。
#: 只记注册失败（网络错误/appmirrord 未就绪），不记"host_port 还读不到"那种
#: 更早的失败——appmirrord 都还没发布端口时本来就是零成本的提前返回，不占用
#: 这份冷却。跟 _session_tokens 一样按 (host_port, session_id) 分区，理由同上：
#: 不能让一个用户/容器的失败误伤其它用户/容器的重试时机。
_session_token_register_cooldown_until: dict[tuple[int, str], float] = {}

#: host_port -> 上一次探活时看到的 appmirrord boot_id，用于识别"这次探活
#: 到的是不是同一个 appmirrord 实例"——按 host_port 记而不是 container.id，
#: 是为了跟 _session_tokens 用同一个维度，清缓存时才能精确按这个维度过滤，
#: 不会像最初那版实现一样把所有容器的缓存一起清掉、误伤其它用户/容器还在
#: 正常运行的 session（Codex review 指出）。
_appmirrord_boot_ids: dict[int, str] = {}


def _invalidate_session_tokens_for_host_port(host_port: int) -> None:
    """appmirrord 实例确定已经换了一个（探活失败触发的 self-heal 重启、或者
    探活通过但 boot_id 变了）时调用：清空这个 host_port 下所有 session 缓存
    的 token（进程内 _session_tokens + 落盘的 .session-token 文件），逼下
    一次 ensure_appmirrord_session_token 重新走一遍注册。只清这个 host_port
    下的条目，不清其它 host_port——同一台宿主机上跑着好几个用户各自的持久
    容器，一个用户的 appmirrord 重启不该影响别人（Codex review 指出）。
    """
    for cache_key in [k for k in _session_tokens if k[0] == host_port]:
        _delete_session_token_file(cache_key[1])
        del _session_tokens[cache_key]


def ensure_appmirrord_session_token(
    session_id: str, user_id: str | None = None
) -> str | None:
    """保证 appmirrord 已经给这个 session 注册过 per-session token，返回这个
    值供 compose_blade_cli_env 注入进 computer CLI 的执行环境
    （BLADE_APPMIRRORD_SESSION_TOKEN）。

    同一个 session 只在第一次调用时真的发一次注册请求（命中进程内缓存直接
    返回），不会每次 bash 工具调用都打一次网络请求；appmirrord 自愈重启后
    _ensure_appmirrord_alive 会主动清空这份缓存（见该方法内注释），逼下一次
    调用重新走一遍。appmirrord 还没起来（宿主端口/全局 token 任一读不到）
    时返回 None——调用方不设这个环境变量，真的发起 computer launch 时会
    收到结构化的 403（session_token_required，Retryable），computer CLI
    已有的重试逻辑负责兜住这个时序窗口，这里不用重试等待去堵它。注册请求
    本身被拒（appmirrord 已经给这个 session 登记过不同的值，见 auth.go 的
    registerSessionToken）跟其它网络失败一样走下面的 httpx.HTTPError 分支
    优雅降级，不单独处理。

    这个函数被 bash.py/skill.py 等异步工具执行路径同步调用（EnvResolver
    协议本身是同步的），下面这次 httpx.post 会真实阻塞共享的 asyncio 事件
    循环。失败结果按 APPMIRRORD_TOKEN_REGISTER_FAILURE_TTL_SEC 冷却缓存，
    避免 appmirrord 还没就绪那段窗口内，每一次工具调用都重新触发一次同样
    的阻塞请求（Codex review 指出）。

    _session_tokens 只是进程内缓存，宿主服务端进程重启会清空它——但
    appmirrord 进程本身通常没有跟着重启，它内存里的登记表还留着重启前的
    旧 token。这时如果直接生成一个新的随机值去注册，会撞上
    registerSessionToken 的"不允许覆盖成不同的值"保护，永久收到 409，会话
    就此不可用直到 appmirrord 自己也重启（Codex review 指出）。命中缓存
    未中之后，先尝试从落盘的 .session-token 文件读回上次注册成功的值——
    host_port 对得上就直接复用（不用重新注册，appmirrord 那边本来就还
    认得它），对不上说明 appmirrord 实例已经换了（容器重建/self-heal，
    _ensure_appmirrord_alive 会在这些场景下主动清掉这份持久化文件，见
    _invalidate_session_tokens_for_host_port），落盘的是过期数据，不能用。
    """
    host_port = read_appmirrord_host_port(session_id, user_id)
    if host_port is None:
        return None
    cache_key = (host_port, session_id)
    if cache_key in _session_tokens:
        return _session_tokens[cache_key]
    now = time.monotonic()
    if now < _session_token_register_cooldown_until.get(cache_key, 0.0):
        return None
    persisted = _read_session_token_file(session_id)
    if persisted is not None and persisted[0] == host_port:
        _session_tokens[cache_key] = persisted[1]
        return persisted[1]
    global_token = read_appmirrord_token(session_id, user_id)
    if not global_token:
        return None
    token = secrets.token_hex(16)
    url = f"http://{_PROXY_HOST}:{host_port}{REGISTER_SESSION_TOKEN_PATH}"
    try:
        resp = httpx.post(
            url,
            json={"session_id": session_id, "token": token},
            headers={"X-Appmirrord-Token": global_token},
            timeout=2.0,
        )
        resp.raise_for_status()
    except httpx.HTTPError:
        logger.warning("向 appmirrord 注册 session token 失败，本次先不注入", exc_info=True)
        _session_token_register_cooldown_until[cache_key] = (
            now + APPMIRRORD_TOKEN_REGISTER_FAILURE_TTL_SEC
        )
        return None
    _session_tokens[cache_key] = token
    _session_token_register_cooldown_until.pop(cache_key, None)
    _write_session_token_file(session_id, host_port, token)
    return token


class DockerAppmirrordMixin:
    """无条件把 appmirrord + computer CLI 注入沙盒并后台启动。"""

    _session_id: str
    CONTAINER_SESSION_DIR: str

    async def _ensure_appmirrord(
        self,
        container: docker.models.containers.Container,
        sandbox_type: str = "default",
    ) -> None:
        """注入 + 启动 appmirrord/computer。无条件执行，不判断任何配置开关。

        幂等：appmirrord 已在监听则跳过启动。只为 default 沙盒发布，理由与
        _ensure_browserd 一致（非 default 沙盒发布会互相覆盖端口/token 文件）。
        """
        if sandbox_type != "default":
            return
        import asyncio

        to_thread = asyncio.to_thread
        try:
            source = self._resolve_appmirrord_binary()
            if source is None:
                logger.warning(
                    "未找到 appmirrord 二进制，跳过注入（通用应用镜像不可用）"
                )
                return
            await self._publish_appmirrord_host_port(container, to_thread)
            # 必须在覆盖二进制之前读旧摘要——注入会把摘要标记文件也一起覆盖成
            # 新值，晚读就永远读到"新==新"，判断不出二进制到底有没有变。
            previous_digest = await self._read_appmirrord_binary_digest(
                container, to_thread
            )
            digest = await self._inject_appmirrord_binary(container, source, to_thread)
            await self._inject_computer_cli(container, to_thread)
            token = self._ensure_global_token()
            await self._start_appmirrord_process(
                container, to_thread, digest, previous_digest, token
            )
        except Exception:
            # appmirrord 是增值功能，注入/启动失败不应阻断会话创建
            logger.warning(
                "appmirrord 注入或启动失败，通用应用镜像本次不可用", exc_info=True
            )

    async def _ensure_appmirrord_alive(
        self,
        container: docker.models.containers.Container,
        sandbox_type: str = "default",
    ) -> None:
        """持久容器缓存命中的快路径上确认 appmirrord 存活，掉了就重新注入/启动。

        补两个快路径跳过 _ensure_appmirrord 留下的洞，跟 _ensure_browserd_alive 同理：
        ① 本次改动上线前就在缓存里的存量持久沙盒永远拿不到注入；② appmirrord 被
        OOM/容器内重启杀掉后无人自愈。
        """
        if sandbox_type != "default":
            return
        import asyncio
        import time

        to_thread = asyncio.to_thread
        cache: dict[str, float] | None = getattr(self, "_appmirrord_alive_until", None)
        if cache is None:
            cache = {}
            self._appmirrord_alive_until = cache
        key = getattr(container, "id", None) or getattr(container, "short_id", "") or ""
        now = time.monotonic()
        if now < cache.get(key, 0.0):
            return
        alive = False
        boot_id: str | None = None
        try:
            # 捕获响应体（不再丢进 /dev/null）——要读里面的 boot_id，见下面
            # 判断 appmirrord 是不是换了个新实例那段。
            command = f"curl -sf -m 1 http://127.0.0.1:{APPMIRRORD_PORT}/health"
            with docker_operation_source("containers.exec_run", "probe_appmirrord"):
                result = await to_thread(
                    container.exec_run,
                    cmd=["sh", "-lc", command],
                    detach=False,
                    workdir=self.CONTAINER_SESSION_DIR,
                )
            alive = getattr(result, "exit_code", None) == 0
            if alive:
                import json

                output = (getattr(result, "output", b"") or b"").decode(errors="replace")
                boot_id = ((json.loads(output).get("data") or {}).get("boot_id")) or None
        except Exception:
            alive = False
        if not alive:
            logger.info("appmirrord 存活探测未通过，触发 self-heal 重新注入/启动")
            await self._ensure_appmirrord(container, sandbox_type)
            # 刚被重新拉起的 appmirrord 内存里的 per-session token 登记表
            # 必然是空的（新进程，不是原来那个）——这条分支之前完全没有
            # 清缓存，宿主侧会在接下来最长 60s（下一次探活周期）内一直
            # 拿着注定被新实例拒绝的旧 token，对应 session 的 computer
            # 调用全部收到 403（Codex review 指出）。不需要跟"alive 分支"
            # 那样比对 boot_id 才能判断是不是新实例——这条分支本来就是
            # "探测到死了、自己重启了它"，直接确定性地清掉这个 host_port
            # 下的缓存（进程内 + 落盘）。
            host_port = read_appmirrord_host_port(
                self._session_id, getattr(self, "_user_id", None)
            )
            if host_port is not None:
                _invalidate_session_tokens_for_host_port(host_port)
        else:
            # 探活通过不代表宿主侧的端口文件（/tmp/blade-appmirrord-ports/
            # 下那个）还在——tmpfiles 清理或运维手动删除会让它消失，之前只有
            # _ensure_appmirrord（真正重新拉起/注入二进制时）才会重新发布，这条
            # 健康探针快路径完全不碰它：容器里的 appmirrord 其实一直正常运行，
            # 后端代理却因为读不到这个文件永远返回 503（Codex review 指出）。
            # 这条路径本来就要做一次容器内 exec_run，顺手把发布也做一遍，成本
            # 可忽略（跟 ALIVE_TTL_SEC 一样低频）。
            #
            # 全局 token 不在这条快路径里处理——它现在是宿主侧自己生成、缓存
            # 的值（见 _ensure_global_token 头注释），不是从容器里读出来的，
            # 这条路径没有"重新发布"的动作可做；缓存文件如果意外丢失，是一个
            # 已知但很窄的残留缺口（需要连端口文件都还在、token 文件单独丢失
            # 这种巧合），不在这次改动的范围内处理。
            await self._publish_appmirrord_host_port(container, to_thread)
            # per-session token 是 appmirrord 进程内存里的登记表，appmirrord
            # 自愈重启（或者二进制升级触发的重启）之后这张表是空的——宿主侧
            # 如果继续拿着重启前缓存的 per-session token，会一直被新实例
            # 拒绝，"电脑镜像"功能对这个 session 就此失效，直到宿主自己的
            # 进程也重启（Codex review 指出）。boot_id 每次进程启动各不相同
            # （见 appmirrord/auth.go），变了就说明是个新实例，需要清掉缓存
            # 逼下一次 compose_blade_cli_env 重新走一遍注册——但只清这个
            # host_port 下的条目，不能像最初那版实现一样把整张 _session_tokens
            # 清空：那样会误伤其它用户/其它容器还在正常运行的 session（Codex
            # review 指出，同一台宿主机上跑着好几个用户各自的持久容器，
            # 一个用户的 appmirrord 重启不该影响别人）。
            host_port = read_appmirrord_host_port(
                self._session_id, getattr(self, "_user_id", None)
            )
            if boot_id and host_port is not None and _appmirrord_boot_ids.get(host_port) != boot_id:
                if host_port in _appmirrord_boot_ids:
                    logger.info(
                        "appmirrord 实例已重启（boot_id 变化），清空 host_port=%s 下缓存的 session token",
                        host_port,
                    )
                    _invalidate_session_tokens_for_host_port(host_port)
                _appmirrord_boot_ids[host_port] = boot_id
        cache[key] = now + APPMIRRORD_ALIVE_TTL_SEC

    async def _publish_appmirrord_host_port(
        self,
        container: docker.models.containers.Container,
        to_thread: Any,
    ) -> None:
        """从 docker 探测 APPMIRRORD_PORT 的宿主端口并落盘，供后端代理读取。"""
        await to_thread(container.reload)
        ports = (container.attrs.get("NetworkSettings", {}) or {}).get(
            "Ports", {}
        ) or {}
        mapping = ports.get(f"{APPMIRRORD_PORT}/tcp") or []
        host_port = next(
            (m.get("HostPort") for m in mapping if m.get("HostPort")), None
        )
        if not host_port:
            logger.warning(
                "未能探测到 appmirrord 宿主端口映射（%s/tcp 未发布）", APPMIRRORD_PORT
            )
            return
        appmirrord_port_file(self._session_id).write_text(str(int(host_port)))
        user_id = getattr(self, "_user_id", "") or ""
        if user_id:
            appmirrord_port_file(user_port_key(user_id)).write_text(str(int(host_port)))
        logger.info("appmirrord 宿主端口: %s -> 沙盒 %s", host_port, APPMIRRORD_PORT)

    def _ensure_global_token(self) -> str:
        """宿主侧是这个全局 token 的源头（不再从沙盒里读）：优先复用之前缓存
        过的值，没有缓存才现生成一个，生成后立刻落盘缓存。保证同一个
        session/user 后续所有对 appmirrord 的调用（不管 appmirrord 进程是不是
        重启过）都用同一个值——appmirrord 自己不再生成、也不再读写任何 token
        文件，只读取启动时通过 environment 传给它的这个值（见 auth.go 头
        注释：沙盒容器内所有进程都是 root，写进容器文件系统的秘密等于没有
        真正保护）。
        """
        cached = read_appmirrord_token(self._session_id, getattr(self, "_user_id", None))
        if cached:
            return cached
        token = secrets.token_hex(16)
        for key in filter(None, (self._session_id, self._appmirrord_token_user_key())):
            path = appmirrord_token_file(key)
            path.write_text(token)
            path.chmod(0o600)
        return token

    def _appmirrord_token_user_key(self) -> str | None:
        user_id = getattr(self, "_user_id", "") or ""
        return user_port_key(user_id) if user_id else None

    def _resolve_appmirrord_binary(self) -> Path | None:
        default_path = resolve_appmirrord_binary()
        return (
            default_path
            if default_path is not None and default_path.is_file()
            else None
        )

    async def _read_appmirrord_binary_digest(
        self,
        container: docker.models.containers.Container,
        to_thread: Any,
    ) -> str | None:
        """读容器里当前的摘要标记文件——代表"正在跑的这份 appmirrord 进程是用
        哪份二进制内容启动的"。必须在这次注入覆盖它之前调用，否则读到的就是
        本次要写入的新值，判断不出二进制到底有没有变化。容器是全新的（第一次
        创建）或者标记文件不存在时返回 None。
        """
        try:
            with docker_operation_source(
                "containers.exec_run", "read_appmirrord_binary_digest"
            ):
                result = await to_thread(
                    container.exec_run,
                    cmd=["cat", APPMIRRORD_BINARY_DIGEST_CONTAINER_PATH],
                    detach=False,
                    workdir=self.CONTAINER_SESSION_DIR,
                )
        except Exception:
            return None
        if getattr(result, "exit_code", None) != 0:
            return None
        output = (getattr(result, "output", b"") or b"").decode(errors="replace").strip()
        return output or None

    async def _inject_appmirrord_binary(
        self,
        container: docker.models.containers.Container,
        source: Path,
        to_thread: Any,
    ) -> str:
        """注入二进制，返回它的内容摘要——连同一份摘要标记文件一起放进沙盒，
        供 _start_appmirrord_process 判断这次注入的二进制是不是跟容器里已经在
        跑的那份不一样（后端镜像升级、旧持久沙盒还活着这个场景）。
        """
        def build_archive() -> tuple[str, bytes]:
            data = source.read_bytes()
            digest = hashlib.sha256(data).hexdigest()
            archive = io.BytesIO()
            info = tarfile.TarInfo("blade-appmirrord")
            info.size = len(data)
            info.mode = 0o755
            digest_bytes = digest.encode()
            digest_info = tarfile.TarInfo(".blade-appmirrord.sha256")
            digest_info.size = len(digest_bytes)
            digest_info.mode = 0o644
            with tarfile.open(fileobj=archive, mode="w") as tar:
                tar.addfile(info, io.BytesIO(data))
                tar.addfile(digest_info, io.BytesIO(digest_bytes))
            archive.seek(0)
            return digest, archive.getvalue()

        digest, archive_data = await to_thread(build_archive)
        with docker_operation_source("containers.put_archive", "install_appmirrord"):
            await to_thread(container.put_archive, "/usr/local/bin", archive_data)
        logger.info("已安装 appmirrord 到沙盒: source=%s", source)
        return digest

    async def _inject_computer_cli(
        self,
        container: docker.models.containers.Container,
        to_thread: Any,
    ) -> None:
        """注入 computer CLI（Go 单文件二进制，agent 操作被镜像应用的手）。

        与 appmirrord 同开关（即无开关）同时机；缺失只降级（agent 少一只手，
        appmirrord 本体照常运行）。
        """
        source = resolve_computer_cli_binary()
        if source is None or not source.is_file():
            logger.warning(
                "未找到 computer CLI 二进制，跳过注入（agent 操作被镜像应用的能力不可用）"
            )
            return

        def build_archive() -> bytes:
            data = source.read_bytes()
            archive = io.BytesIO()
            info = tarfile.TarInfo("computer")
            info.size = len(data)
            info.mode = 0o755
            with tarfile.open(fileobj=archive, mode="w") as tar:
                tar.addfile(info, io.BytesIO(data))
            archive.seek(0)
            return archive.getvalue()

        archive_data = await to_thread(build_archive)
        with docker_operation_source("containers.put_archive", "install_computer_cli"):
            await to_thread(container.put_archive, "/usr/local/bin", archive_data)
        logger.info("已安装 computer CLI 到沙盒: source=%s", source)

    async def _start_appmirrord_process(
        self,
        container: docker.models.containers.Container,
        to_thread: Any,
        digest: str,
        previous_digest: str | None,
        token: str,
    ) -> None:
        # 幂等启动：已在监听则退出；否则 nohup 后台起。appmirrord 自身惰性拉 Xvnc，
        # 空转时只是个几 MB 的 HTTP server。
        #
        # 真实复现过的坑：这条幂等判断只看"端口有没有人在监听"，不看监听的是
        # 不是这次刚注入的这份二进制——后端镜像升级后，用户的持久沙盒容器还
        # 活着，_ensure_appmirrord 把新二进制 put_archive 进去，但旧进程仍在
        # 监听同一个端口，健康检查照样通过，新二进制永远没有机会真正跑起来，
        # 镜像升级里对 appmirrord 的修复只能等进程/容器碰巧死掉才会生效（这个
        # 会话里手工验证时反复靠 pkill -9 + 重新拉起才能测到新版本，就是在
        # 踩这个坑）。digest 跟这次实际落盘的二进制内容摘要一起注入到容器里
        # （见 _inject_appmirrord_binary），跟上一次落盘时留下的 previous_digest
        # 一比对：不一样就说明二进制真的换了，先杀掉可能还在跑的旧进程再起
        # 新的，不能再指望旧进程自己会重启。
        if previous_digest != digest:
            # 真实复现过的另一个坑：这整条 command 字符串是当 sh -lc 的参数传下去
            # 的，意味着调用它的这个 sh 进程自己的完整命令行里也字面包含了
            # APPMIRRORD_CONTAINER_PATH 这个路径（因为 pkill 的匹配参数本身就在
            # 这条命令行里）。pkill -f 是拿模式去匹配"进程的完整命令行"，不加
            # 锚定的话，这个 sh 自己也会被匹配上、在跑到后面的 nohup 之前就被
            # 杀掉，appmirrord 直接停摆、要等下一次 self-heal 才会被发现。用 ^
            # 锚定到命令行开头：真正的目标进程是 nohup 直接起的
            # APPMIRRORD_CONTAINER_PATH 本身，它的命令行就是以这个路径开头，
            # 而调用者 sh 的命令行开头是 sh/-lc，锚定后精确只打中前者。
            # pkill 只负责发一次信号，不等目标进程真正退出、让出它占用的端口——
            # SIGKILL 投递和内核真正回收该进程（含它的监听 socket）之间有一段
            # 短暂窗口，紧跟着起的新进程可能在旧进程还没真正让出端口时就抢着
            # bind，直接 EADDRINUSE 退出；这条 exec_run 本身走的是 nohup 后台
            # 起、不等新进程结果就返回，Python 侧看到的 exit_code 只反映"这条
            # shell 命令本身跑没跑成功"，看不出新进程是不是刚起来就死了，
            # appmirrord 会一直不可用，要等到下一次 _ensure_appmirrord_alive
            # 的存活探测周期（最长 60s）才会被发现、重新拉起（Codex review
            # 指出）。
            #
            # 先发不带 -9 的 pkill（SIGTERM），不能一上来就 SIGKILL——SIGKILL
            # 没法被进程自己捕获处理，appmirrord 的 actor 当前管着的目标/Xvnc/
            # websockify 全是各自 Setpgid 独立成组的子进程，appmirrord 自己被
            # SIGKILL 不会牵连它们，会变成孤儿一直占着 display/端口，新起的
            # 进程对它们一无所知，下次 launch 在同一个 display 上直接撞车
            # （Codex review 指出，appmirrord 侧配套加了 SIGTERM 处理：收到信号
            # 先收拾所有子进程再退出，见 main.go handleGracefulShutdown）。给
            # 2 秒预算等它自己优雅退出（10×200ms）——旧版本 appmirrord 不认
            # SIGTERM 时走的是默认行为（立即终止，同 SIGKILL 效果），pgrep 探测
            # 会在第一轮就发现进程已经不在了，不会真的等满 2 秒。2 秒后如果还
            # 活着（比如卡在收拾子进程的过程中），兜底补一次真正的 SIGKILL，
            # 再给 1 秒确认。
            restart_prefix = (
                f'pkill -f "^{APPMIRRORD_CONTAINER_PATH}" >/dev/null 2>&1; '
                f'for i in $(seq 1 10); do pgrep -f "^{APPMIRRORD_CONTAINER_PATH}" '
                f">/dev/null 2>&1 || break; sleep 0.2; done; "
                f'pkill -9 -f "^{APPMIRRORD_CONTAINER_PATH}" >/dev/null 2>&1; '
                f'for i in $(seq 1 10); do pgrep -f "^{APPMIRRORD_CONTAINER_PATH}" '
                f">/dev/null 2>&1 || break; sleep 0.1; done; "
            )
        else:
            restart_prefix = (
                f"if curl -sf -m 1 http://127.0.0.1:{APPMIRRORD_PORT}/health "
                ">/dev/null 2>&1; then exit 0; fi; "
            )
        command = restart_prefix + "(nohup {bin} >{log} 2>&1 </dev/null &)".format(
            bin=APPMIRRORD_CONTAINER_PATH,
            log=APPMIRRORD_LOG_PATH,
        )
        # 上面等旧进程死透只是缩小竞态窗口，不是消除——新进程起来之后，用一段
        # 短轮询把这条 shell 命令的退出码变成"新进程到底起没起来"的真实信号，
        # 不管走的是幂等分支还是刚重启，只要最终没能探通健康检查就报非零，
        # 让调用方（_ensure_appmirrord）的告警日志真实反映失败，而不是永远
        # 显示"命令执行成功"却查不出新进程其实没起来。
        command += (
            "; for i in $(seq 1 20); do "
            f"curl -sf -m 1 http://127.0.0.1:{APPMIRRORD_PORT}/health "
            ">/dev/null 2>&1 && exit 0; sleep 0.1; done; exit 1"
        )
        # APPMIRRORD_TOKEN 通过 exec_run 的 environment 参数传（Docker Engine
        # API 层面单独下发），不拼进 command 字符串——拼进去的话这个值会字面
        # 出现在这条 sh -lc 的命令行参数里，跟这次调用重点要堵住的"秘密写进
        # 容器可见位置"是同一类暴露（ps aux 能看到别的进程的完整命令行）。
        # nohup 拉起的 blade-appmirrord 会继承这个环境变量，只有它自己的
        # 后续进程生命周期里持有这个值（见 auth.go 头注释）。
        with docker_operation_source("containers.exec_run", "start_appmirrord"):
            result = await to_thread(
                container.exec_run,
                cmd=["sh", "-lc", command],
                detach=False,
                workdir=self.CONTAINER_SESSION_DIR,
                environment={"APPMIRRORD_TOKEN": token},
            )
        exit_code = getattr(result, "exit_code", None)
        if exit_code not in (0, None):
            output = getattr(result, "output", b"")
            logger.warning(
                "appmirrord 启动返回非零: exit=%s output=%r", exit_code, output
            )
