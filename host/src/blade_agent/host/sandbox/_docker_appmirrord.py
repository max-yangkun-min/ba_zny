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

import io
import logging
import re
import tarfile
import tempfile
from pathlib import Path
from typing import TYPE_CHECKING, Any

from ._docker_browserd import user_port_key
from ._docker_provider_utils import (
    resolve_appmirrord_binary,
    resolve_computer_cli_binary,
)
from ._docker_stats import docker_operation_source

if TYPE_CHECKING:
    import docker.models.containers

logger = logging.getLogger(__name__)

APPMIRRORD_CONTAINER_PATH = "/usr/local/bin/blade-appmirrord"
APPMIRRORD_PORT = 9224
APPMIRRORD_LOG_PATH = "/tmp/blade-appmirrord.log"
#: computer CLI（agent 操作被镜像应用的手）的注入路径。
COMPUTER_CLI_CONTAINER_PATH = "/usr/local/bin/computer"
#: appmirrord 鉴权 token 在沙盒内的落盘路径（与 appmirrord/auth.go 的默认值一致）。
APPMIRRORD_TOKEN_CONTAINER_PATH = "/tmp/blade-appmirrord.token"
#: 缓存命中快路径上 appmirrord 存活探测的结果缓存时长（秒），同 browserd 的做法。
APPMIRRORD_ALIVE_TTL_SEC = 60.0


def appmirrord_port_file(session_id: str) -> Path:
    """appmirrord 宿主端口的落盘路径——**宿主侧** /tmp，不挂进沙盒（沙盒无法篡改）。

    约定与 browserd_port_file 一致，只是换了个子目录，避免两套端口文件互相覆盖。
    """
    safe = re.sub(r"[^A-Za-z0-9_.-]", "_", session_id or "anon")[:128]
    base = Path(tempfile.gettempdir()) / "blade-appmirrord-ports"
    base.mkdir(parents=True, exist_ok=True)
    return base / f"{safe}.port"


def appmirrord_token_file(session_id: str) -> Path:
    """appmirrord 鉴权 token 的宿主侧落盘路径（与端口文件同目录、同键名规则）。"""
    return appmirrord_port_file(session_id).with_suffix(".token")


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
            await self._inject_appmirrord_binary(container, source, to_thread)
            await self._inject_computer_cli(container, to_thread)
            await self._start_appmirrord_process(container, to_thread)
            await self._publish_appmirrord_token(container, to_thread)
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

        cache: dict[str, float] | None = getattr(self, "_appmirrord_alive_until", None)
        if cache is None:
            cache = {}
            self._appmirrord_alive_until = cache
        key = getattr(container, "id", None) or getattr(container, "short_id", "") or ""
        now = time.monotonic()
        if now < cache.get(key, 0.0):
            return
        alive = False
        try:
            command = (
                f"curl -sf -m 1 http://127.0.0.1:{APPMIRRORD_PORT}/health "
                ">/dev/null 2>&1"
            )
            with docker_operation_source("containers.exec_run", "probe_appmirrord"):
                result = await asyncio.to_thread(
                    container.exec_run,
                    cmd=["sh", "-lc", command],
                    detach=False,
                    workdir=self.CONTAINER_SESSION_DIR,
                )
            alive = getattr(result, "exit_code", None) == 0
        except Exception:
            alive = False
        if not alive:
            logger.info("appmirrord 存活探测未通过，触发 self-heal 重新注入/启动")
            await self._ensure_appmirrord(container, sandbox_type)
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

    async def _publish_appmirrord_token(
        self,
        container: docker.models.containers.Container,
        to_thread: Any,
    ) -> None:
        """从沙盒内读出 appmirrord 生成的鉴权 token，落盘宿主侧供后端代理使用。"""
        import asyncio

        token = ""
        for _ in range(5):
            with docker_operation_source(
                "containers.exec_run", "read_appmirrord_token"
            ):
                result = await to_thread(
                    container.exec_run,
                    cmd=["cat", APPMIRRORD_TOKEN_CONTAINER_PATH],
                    detach=False,
                    workdir=self.CONTAINER_SESSION_DIR,
                )
            if getattr(result, "exit_code", None) == 0:
                token = (
                    (getattr(result, "output", b"") or b"")
                    .decode(errors="replace")
                    .strip()
                )
                if token:
                    break
            await asyncio.sleep(0.2)
        if not token:
            logger.warning(
                "未能读到 appmirrord 鉴权 token，镜像代理将被 appmirrord 拒绝"
            )
            return
        for key in filter(None, (self._session_id, self._appmirrord_token_user_key())):
            path = appmirrord_token_file(key)
            path.write_text(token)
            path.chmod(0o600)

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

    async def _inject_appmirrord_binary(
        self,
        container: docker.models.containers.Container,
        source: Path,
        to_thread: Any,
    ) -> None:
        data = source.read_bytes()
        archive = io.BytesIO()
        info = tarfile.TarInfo("blade-appmirrord")
        info.size = len(data)
        info.mode = 0o755
        with tarfile.open(fileobj=archive, mode="w") as tar:
            tar.addfile(info, io.BytesIO(data))
        archive.seek(0)
        with docker_operation_source("containers.put_archive", "install_appmirrord"):
            await to_thread(container.put_archive, "/usr/local/bin", archive.getvalue())
        logger.info("已安装 appmirrord 到沙盒: source=%s", source)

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
        data = source.read_bytes()
        archive = io.BytesIO()
        info = tarfile.TarInfo("computer")
        info.size = len(data)
        info.mode = 0o755
        with tarfile.open(fileobj=archive, mode="w") as tar:
            tar.addfile(info, io.BytesIO(data))
        archive.seek(0)
        with docker_operation_source("containers.put_archive", "install_computer_cli"):
            await to_thread(container.put_archive, "/usr/local/bin", archive.getvalue())
        logger.info("已安装 computer CLI 到沙盒: source=%s", source)

    async def _start_appmirrord_process(
        self,
        container: docker.models.containers.Container,
        to_thread: Any,
    ) -> None:
        # 幂等启动：已在监听则退出；否则 nohup 后台起。appmirrord 自身惰性拉 Xvnc，
        # 空转时只是个几 MB 的 HTTP server。
        command = (
            "if curl -sf -m 1 http://127.0.0.1:{port}/health >/dev/null 2>&1; then exit 0; fi; "
            "(nohup {bin} >{log} 2>&1 </dev/null &)"
        ).format(
            port=APPMIRRORD_PORT,
            bin=APPMIRRORD_CONTAINER_PATH,
            log=APPMIRRORD_LOG_PATH,
        )
        with docker_operation_source("containers.exec_run", "start_appmirrord"):
            result = await to_thread(
                container.exec_run,
                cmd=["sh", "-lc", command],
                detach=False,
                workdir=self.CONTAINER_SESSION_DIR,
            )
        exit_code = getattr(result, "exit_code", None)
        if exit_code not in (0, None):
            output = getattr(result, "output", b"")
            logger.warning(
                "appmirrord 启动返回非零: exit=%s output=%r", exit_code, output
            )
