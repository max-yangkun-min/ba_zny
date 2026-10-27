"""在沙盒内注入并启动 blade-mobiled（手机隧道服务）。

与 browserd 同一套机制：产物随后端注入沙盒、在容器内后台启动、探活自愈。
三点和 browserd 不同，都是产品语义上的：

- **只在 default 沙盒里跑**（手机属于用户，不属于某个会话），一个用户一个实例。
- **启动失败只是降级**：手机不可用不能拖累沙盒本身的创建与复用，所以这里的
  每条失败路径都只记 warning。
- **控制端口固定 6410**，与 browserd 的 9223、runner daemon 端口池都不重叠。
  端口映射在容器创建时发布（见 docker_container_create.py），与 browserd 同形。

后端代理每次连接时按需推导 (宿主端口, token)，不落盘：容器 ID 每代不同，
旧条目永远匹配不到活容器，所以不需要失效逻辑。
"""

from __future__ import annotations

import io
import logging
import tarfile
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any

from ._docker_assets import SandboxAsset, put_assets_if_changed
from ._docker_provider_utils import resolve_phone_cli_script
from ._docker_threads import docker_to_thread

if TYPE_CHECKING:
    import docker.models.containers

logger = logging.getLogger(__name__)

MOBILED_CONTAINER_PATH = "/usr/local/bin/blade-mobiled"
#: 控制端口：HTTP 控制面 + WHEP 信令。发布到宿主回环，与 browserd 同形。
MOBILED_CONTROL_PORT = 6410
MOBILED_LOG_PATH = "/tmp/blade-mobiled.log"
MOBILED_TOKEN_CONTAINER_PATH = "/tmp/blade-mobiled.token"
MOBILED_ALIVE_TTL_SEC = 60.0
#: mobiled 从容器里这个路径取 scrcpy-server（由 BA 注入，见 resolve_scrcpy_server）。
#:
#: 必须和注入的目标目录一致：SandboxAsset 只能指定文件名，落点由
#: put_assets_if_changed 的 dest 决定，而它和 mobiled 二进制共用 /usr/local/bin。
#: 写成 /usr/local/lib 的话文件确实注入进去了、mobiled 也确实起了，但采集启动时
#: 报 "scrcpy-server not found"——而日志看起来像没注入成功，排查会跑偏。
MOBILED_SCRCPY_SERVER_PATH = "/usr/local/bin/scrcpy-server"

#: 仓库里随代码一起分发的 scrcpy-server。文件名带版本号：scrcpy 的客户端和
#: 服务端协议按版本对齐，同名文件换了内容却看不出来时，排查会非常难受。
#:
#: 为什么放进仓库而不是构建时下载：它是 Android 的 DEX 包（zip），跟宿主和
#: 沙盒的 CPU 架构都无关，一份文件到处能用；而本项目要求离线部署也能构建，
#: 构建期 curl 一个外网地址不成立。
SCRCPY_SERVER_BUNDLED = "builtin/third-party/scrcpy-server-4.1"

#: 本机装了 scrcpy 时也能用。排在仓库那份后面——版本跟 mobiled 对齐的那份
#: 优先，这样开发者机器上装的是别的版本也不会莫名覆盖。
SCRCPY_SERVER_CANDIDATES = (
    "/opt/homebrew/share/scrcpy/scrcpy-server",
    "/usr/local/share/scrcpy/scrcpy-server",
    "/usr/share/scrcpy/scrcpy-server",
)


def _repo_root() -> Path:
    """仓库根目录。

    从本文件反推：host/src/blade_agent/host/sandbox/_docker_mobiled.py 往上数
    六级。打包成原生扩展后 __file__ 仍指向同一位置。
    """
    return Path(__file__).resolve().parents[5]


def _derive_mobiled_token(container_id: str) -> str:
    """按容器 ID 从进程凭据派生 token。"""
    import hashlib
    import hmac
    import os

    seed = (
        os.environ.get("BLADE_SANDBOX_SERVICE_TOKEN")
        or os.environ.get("SESSION_SECRET")
        or "blade-mobiled"
    ).encode()
    digest = hmac.new(seed, container_id.encode(), hashlib.sha256).digest()
    # 与原来 token_urlsafe(32) 的长度接近；mobiled 那头只做常量时间比较，
    # 不关心具体格式。
    import base64

    return base64.urlsafe_b64encode(digest).decode().rstrip("=")


def resolve_scrcpy_server() -> Path | None:
    """定位 scrcpy-server。

    版本必须和 ``capture.DefaultScrcpyVersion`` 一致：scrcpy 的客户端和服务端
    协议是按版本对齐的，版本不匹配时手机那头会启动失败，而错误信息通常只是
    "server did not start"，看不出是版本问题。
    """
    import os

    override = (os.environ.get("SCRCPY_SERVER") or "").strip()
    candidates = []
    if override:
        candidates.append(override)
    candidates.append(str(_repo_root() / SCRCPY_SERVER_BUNDLED))
    candidates.extend(SCRCPY_SERVER_CANDIDATES)
    for raw in candidates:
        path = Path(raw)
        if path.is_file():
            return path
    return None

#: 按容器 ID 记住 token，避免每次代理都读一次容器文件。
_mobiled_token_memo: dict[str, str] = {}


@dataclass(frozen=True)
class MobiledEndpoint:
    """后端代理连某个沙盒 mobiled 需要的一对值。"""

    container_id: str
    host_port: int
    #: 刚启动、token 文件还没写出来时为 None——代理照样能连，只是会被拒绝，
    #: 由自愈路径重试。
    token: str | None


class MobiledDormant(Exception):
    """容器存在但没在跑（空闲回收 / 手动停止）——手机隧道已休眠。"""


def forget_mobiled_token(container_id: str | None = None) -> None:
    """清掉记住的 token：传容器 ID 清一个，不传全清。"""
    if container_id is None:
        _mobiled_token_memo.clear()
    else:
        _mobiled_token_memo.pop(container_id, None)


def _read_mobiled_token(container: Any) -> str | None:
    """从容器里读 token 文件。读不到返回 None，由调用方当作"还没就绪"。"""
    try:
        result = container.exec_run(cmd=["cat", MOBILED_TOKEN_CONTAINER_PATH], detach=False)
    except Exception:
        logger.debug("读取 mobiled token 失败", exc_info=True)
        return None
    if getattr(result, "exit_code", None) != 0:
        return None
    raw = getattr(result, "output", b"") or b""
    token = raw.decode("utf-8", errors="replace").strip()
    return token or None


class DockerMobiledMixin:
    """把 blade-mobiled 注入沙盒并后台启动。"""

    _config: Any
    _session_id: str
    CONTAINER_SESSION_DIR: str

    async def _ensure_mobiled(
        self,
        container: docker.models.containers.Container,
        sandbox_type: str = "default",
    ) -> None:
        """注入 + 启动 blade-mobiled。

        幂等：已在监听则跳过启动——兼顾持久沙盒复用与自愈（进程被 OOM 或
        容器内重启丢失时，下次调用重新拉起）。
        """
        if sandbox_type != "default":
            return

        to_thread = docker_to_thread
        try:
            source = self._resolve_mobiled_binary()
            if source is None:
                logger.warning("未找到 mobiled 二进制，跳过注入（手机连接不可用）")
                return
            assets = [SandboxAsset("blade-mobiled", source, 0o755)]
            phone_cli = resolve_phone_cli_script()
            if phone_cli is not None and Path(phone_cli).is_file():
                # The agent reads the device list from here instead of guessing
                # a port mapping; see builtin/skills/sandbox-phone.
                assets.append(SandboxAsset("phone-devices", Path(phone_cli), 0o755))
            scrcpy = resolve_scrcpy_server()
            if scrcpy is not None:
                assets.append(SandboxAsset("scrcpy-server", scrcpy, 0o644))
            else:
                logger.warning("未找到 scrcpy-server，手机画面预览不可用（adb 不受影响）")
            outcome = await put_assets_if_changed(
                container,
                to_thread,
                assets=tuple(assets),
                dest="/usr/local/bin",
                read_operation="read_mobiled_assets",
                put_operation="install_mobiled",
                label="mobiled",
            )
            digest = outcome.digest(MOBILED_CONTAINER_PATH)
            previous_digest = outcome.previous_digest(MOBILED_CONTAINER_PATH)
            await self._start_mobiled_process(container, to_thread, digest, previous_digest)
            forget_mobiled_token(str(getattr(container, "id", "") or "") or None)
        except Exception:
            logger.warning("mobiled 注入或启动失败（gRPC 之外的 docker 路径），手机连接本次不可用", exc_info=True)

    async def _ensure_mobiled_alive(
        self,
        container: docker.models.containers.Container,
        sandbox_type: str = "default",
        *,
        force: bool = False,
    ) -> None:
        """持久容器缓存命中的快路径上确认 mobiled 存活，掉了就重新注入/启动。

        成本：一次容器内 curl，结果按容器 ID 缓存 MOBILED_ALIVE_TTL_SEC。
        ``force=True``（用户点刷新时）绕开 TTL 并忘掉记住的 token。
        """
        if sandbox_type != "default":
            return

        to_thread = docker_to_thread
        cache: dict[str, float] | None = getattr(self, "_mobiled_alive_until", None)
        if cache is None:
            cache = {}
            self._mobiled_alive_until = cache
        key = getattr(container, "id", None) or getattr(container, "short_id", "") or ""
        now = time.monotonic()
        if force:
            forget_mobiled_token(key or None)
        elif now < cache.get(key, 0.0):
            return

        alive = False
        try:
            result = await to_thread(
                container.exec_run,
                cmd=[
                    "sh",
                    "-lc",
                    f"curl -sf -m 1 http://127.0.0.1:{MOBILED_CONTROL_PORT}/healthz >/dev/null 2>&1",
                ],
                detach=False,
                workdir=self.CONTAINER_SESSION_DIR,
            )
            alive = getattr(result, "exit_code", None) == 0
        except Exception:
            alive = False
        if not alive:
            logger.info("mobiled 存活探测未通过，触发自愈重新注入/启动")
            await self._ensure_mobiled(container, sandbox_type)
        cache[key] = now + MOBILED_ALIVE_TTL_SEC

    def _resolve_mobiled_binary(self) -> Path | None:
        from ._docker_provider_utils import resolve_mobiled_binary

        path = resolve_mobiled_binary()
        return path if path is not None and Path(path).is_file() else None

    async def _start_mobiled_process(
        self,
        container: docker.models.containers.Container,
        to_thread: Any,
        digest: str,
        previous_digest: str | None,
    ) -> None:
        """写 token 并按需（重新）启动进程。

        二进制变化时先 SIGTERM 再 SIGKILL：mobiled 在收到 SIGTERM 时会断开
        已接的手机隧道，直接 kill 会把这些会话留给 smux 的 keepalive 超时。
        """
        token = self._mobiled_token(str(getattr(container, "id", "") or ""))
        self._write_mobiled_token(container, token)

        if previous_digest != digest:
            restart_prefix = (
                f'pkill -f "^{MOBILED_CONTAINER_PATH}" >/dev/null 2>&1; '
                f'for i in $(seq 1 50); do pgrep -f "^{MOBILED_CONTAINER_PATH}" '
                f">/dev/null 2>&1 || break; sleep 0.2; done; "
                f'pkill -9 -f "^{MOBILED_CONTAINER_PATH}" >/dev/null 2>&1; '
            )
        else:
            restart_prefix = (
                f"if curl -sf -m 1 http://127.0.0.1:{MOBILED_CONTROL_PORT}/healthz "
                ">/dev/null 2>&1; then exit 0; fi; "
            )
        command = restart_prefix + (
            # 必须监听 0.0.0.0：端口是靠 docker 发布到宿主的，映射流量从容器网卡进来，
# 绑 127.0.0.1 时宿主连 6410 会一直失败（端口映射看起来正常，实际没人接）。
            "(nohup {bin} -listen 0.0.0.0:{port} -token-file {token_file} "
            "-scrcpy-server {server} >{log} 2>&1 </dev/null &)"
        ).format(
            bin=MOBILED_CONTAINER_PATH,
            port=MOBILED_CONTROL_PORT,
            token_file=MOBILED_TOKEN_CONTAINER_PATH,
            server=MOBILED_SCRCPY_SERVER_PATH,
            log=MOBILED_LOG_PATH,
        )
        command += (
            "; for i in $(seq 1 20); do "
            f"curl -sf -m 1 http://127.0.0.1:{MOBILED_CONTROL_PORT}/healthz "
            ">/dev/null 2>&1 && exit 0; sleep 0.1; done; exit 1"
        )
        result = await to_thread(
            container.exec_run,
            cmd=["sh", "-lc", command],
            detach=False,
            workdir=self.CONTAINER_SESSION_DIR,
        )
        exit_code = getattr(result, "exit_code", None)
        if exit_code not in (0, None):
            output = getattr(result, "output", b"")
            logger.warning("mobiled 启动返回非零: exit=%s output=%r", exit_code, output)

    def _mobiled_token(self, container_id: str) -> str:
        """这块沙盒的 mobiled 服务 token。

        **必须由容器 ID 派生，不能每次随机生成**：BA 每次重启都会新建
        provider 实例，随机值意味着容器里的 mobiled 还在用旧 token，两边对不上，
        用户看到的是"手机画面不可达"——而重启一次 mobiled 又会好，看起来像
        玄学。派生之后，只要容器没变，谁来算都是同一个值。

        用 HMAC 而不是裸哈希：派生密钥用进程外的凭据，拿到容器 ID 也算不出
        token。容器重建 → ID 变 → token 换新，正是我们要的。
        """
        return _derive_mobiled_token(container_id)

    @staticmethod
    def _write_mobiled_token(container: Any, token: str) -> None:
        payload = token.encode()

        archive = io.BytesIO()
        with tarfile.open(fileobj=archive, mode="w") as tar:
            info = tarfile.TarInfo("blade-mobiled.token")
            info.size = len(payload)
            info.mode = 0o600
            tar.addfile(info, io.BytesIO(payload))
        archive.seek(0)
        container.put_archive("/tmp", archive.getvalue())
        _mobiled_token_memo[str(getattr(container, "id", "") or "")] = token


def mobiled_host_port_of(container: Any) -> int | None:
    """从容器属性里读 6410 映射到宿主的端口；未发布返回 None。"""
    ports = getattr(container, "attrs", {}).get("NetworkSettings", {}).get("Ports") or {}
    for key, bindings in ports.items():
        if not key.startswith(f"{MOBILED_CONTROL_PORT}/"):
            continue
        for binding in bindings or []:
            host_port = str(binding.get("HostPort") or "").strip()
            if host_port.isdigit():
                return int(host_port)
    return None


def resolve_mobiled_endpoint(
    client: Any,
    *,
    find_container: Callable[[Any], Any | None],
) -> MobiledEndpoint | None:
    """推导 (容器 ID, 宿主端口, token)。

    返回 None 表示没有容器或端口还没发布（未就绪）；容器存在但没在跑时抛
    MobiledDormant，让调用方给出"沙盒已休眠"而不是"手机不可用"。
    """
    container = find_container(client)
    if container is None:
        return None
    if getattr(container, "status", None) != "running":
        raise MobiledDormant()
    host_port = mobiled_host_port_of(container)
    if host_port is None:
        return None
    container_id = str(getattr(container, "id", "") or "")
    token = _mobiled_token_memo.get(container_id)
    if token is None:
        token = _read_mobiled_token(container)
        if token and container_id:
            _mobiled_token_memo[container_id] = token
    return MobiledEndpoint(container_id=container_id, host_port=host_port, token=token)
