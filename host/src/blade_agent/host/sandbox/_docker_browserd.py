"""在沙盒内注入并启动 blade-browserd（浏览器镜像服务）。

与 blade CLI 同机制：产物随后端注入沙盒；仅在浏览器镜像功能开启时执行。
browserd 监听容器内 :9223（不映射宿主、不占端口池），由后端 WS 代理经容器 IP 访问。
"""

from __future__ import annotations

import hashlib
import io
import json
import logging
import tarfile
import tempfile
from collections.abc import Mapping
from pathlib import Path
from typing import TYPE_CHECKING, Any

from ._docker_provider_utils import (
    resolve_browserd_binary,
    resolve_chrome_cli_script,
    safe_endpoint_file_key,
)
from ._docker_stats import docker_operation_source

if TYPE_CHECKING:
    import docker.models.containers

logger = logging.getLogger(__name__)

BROWSERD_CONTAINER_PATH = "/usr/local/bin/blade-browserd"
BROWSERD_PORT = 9223
BROWSERD_LOG_PATH = "/tmp/blade-browserd.log"
#: 沙盒内落盘的二进制内容摘要，供 _start_browserd_process 判断"这次要注入的
#: 二进制跟容器里已经在跑的是不是同一份"——见该函数头注释。
BROWSERD_BINARY_DIGEST_CONTAINER_PATH = "/usr/local/bin/.blade-browserd.sha256"
#: 登录态持久化开启时的 Chrome profile 目录：持久沙盒把 /root 挂到按用户命名的
#: 持久卷（即用户在 blade-os 的家目录），放这里天然按用户隔离、跨会话保留。
BROWSERD_PROFILE_CONTAINER_PATH = "/root/.blade/browser-profile"
#: chrome CLI（LLM 操作共享 Chrome 的手，WP5）的注入路径。
CHROME_CLI_CONTAINER_PATH = "/usr/local/bin/chrome"
#: browserd 鉴权 token 在沙盒内的落盘路径（与 browserd/auth.go 的默认值一致）。
BROWSERD_TOKEN_CONTAINER_PATH = "/tmp/blade-browserd.token"
#: 当前用户的 Blade Agent 浏览器登录配置。/root 来自用户持久 Home，容器重建后仍在。
BROWSERD_AUTH_CONTAINER_PATH = "/root/.blade/browser-auth.json"
#: 缓存命中快路径上 browserd 存活探测的结果缓存时长（秒）。探测本身只是一次
#: 容器内 curl，但快路径每个请求都会走，不加 TTL 会把它变成高频 exec。
BROWSERD_ALIVE_TTL_SEC = 60.0
_browser_auth_payloads: dict[str, bytes] = {}


def browserd_port_file(session_id: str) -> Path:
    """browserd 宿主端口的落盘路径——**宿主侧** /tmp，不挂进沙盒（沙盒无法篡改）。

    安全：不能存到会话 workspace（那目录 RW 挂进沙盒，沙盒内代码可改，把后端代理
    骗到别的端口/会话）。provider 写、后端代理读，两者同进程共享宿主文件系统。
    """
    safe = safe_endpoint_file_key(session_id)
    base = Path(tempfile.gettempdir()) / "blade-browserd-ports"
    base.mkdir(parents=True, exist_ok=True)
    return base / f"{safe}.port"


def browserd_token_file(session_id: str) -> Path:
    """browserd 鉴权 token 的宿主侧落盘路径（与端口文件同目录、同键名规则）。

    token 由 browserd 在沙盒内首次启动时生成（见 browserd/auth.go），provider
    启动后 exec 读出并落到这里；后端代理请求 browserd 时带上（X-Browserd-Token），
    否则非 loopback 来源会被 browserd 拒绝——这是堵「同 bridge 网络跨沙盒直连」的锁。
    """
    return browserd_port_file(session_id).with_suffix(".token")


def browserd_dormant_file(user_id: str) -> Path:
    """Marker written when the user's persistent default sandbox is reaped."""
    return browserd_port_file(user_port_key(user_id)).with_suffix(".dormant")


def mark_browserd_dormant(user_id: str) -> None:
    """Publish the intentional browser shutdown and remove stale endpoints."""
    key = user_port_key(user_id)
    browserd_port_file(key).unlink(missing_ok=True)
    browserd_token_file(key).unlink(missing_ok=True)
    browserd_dormant_file(user_id).write_text("1")


def is_browserd_dormant(user_id: str) -> bool:
    return browserd_dormant_file(user_id).is_file()


def user_port_key(user_id: str) -> str:
    """按用户命名的端口文件键（"user-" 前缀避免与 sid 撞）。持久沙盒按用户复用、
    多会话共享同一个 browserd，端口文件须按用户可寻址，否则新会话拿不到端口。"""
    return f"user-{user_id}"


def _read_port_file(key: str) -> int | None:
    try:
        port = int(browserd_port_file(key).read_text().strip())
        return port if port > 0 else None
    except (OSError, ValueError):
        return None


def _read_token_file(key: str) -> str | None:
    try:
        token = browserd_token_file(key).read_text().strip()
        return token or None
    except OSError:
        return None


def read_browserd_token(session_id: str, user_id: str | None = None) -> str | None:
    """读取 browserd 鉴权 token（后端代理用），读取优先级与端口一致（用户键优先）。"""
    token = _read_token_file(user_port_key(user_id)) if user_id else None
    if token is None:
        token = _read_token_file(session_id)
    return token


def read_browserd_host_port(session_id: str, user_id: str | None = None) -> int | None:
    """读取 browserd 的宿主端口（后端代理用）。

    **优先按用户读**：持久沙盒按用户共享一个容器/browserd，用户键在每次
    _publish_browserd_host_port 都会刷新，是唯一保证指向当前容器的一份。
    会话键只在「触发容器（重）建的那个会话」里刷新——容器重建后，其它更早
    会话的文件仍指向旧宿主端口（Connection refused，端口被 Docker 复用给
    别的容器时更会连错对象），所以只作无 user_id 时的兜底（直连 provider
    的嵌入场景/测试）。未启用/未就绪时返回 None。"""
    port = _read_port_file(user_port_key(user_id)) if user_id else None
    if port is None:
        port = _read_port_file(session_id)
    return port


class DockerBrowserdMixin:
    """浏览器镜像开启时，把 browserd 注入沙盒并后台启动。"""

    _config: Any
    _session_id: str
    CONTAINER_SESSION_DIR: str

    async def _ensure_browserd(
        self,
        container: docker.models.containers.Container,
        sandbox_type: str = "default",
    ) -> None:
        """注入 + 启动 browserd。

        幂等：browserd 已在监听则跳过启动 —— 兼顾持久沙盒复用与 self-heal
        （进程被 OOM/重启丢失时，下次调用重新拉起）。

        只为 default 沙盒发布：镜像面板与 chrome 命令都在 default 沙盒里跑。同一用户的
        非 default 沙盒（带自己 sandbox.type 的 skill 容器）若也发布，会覆盖掉 default
        的 user 级端口/token 文件，面板就连到了最后创建的 skill 容器的 browserd 上，
        显示空白或错误页面（见 PR review）。
        """
        if sandbox_type != "default":
            return
        import asyncio

        to_thread = asyncio.to_thread
        try:
            source = self._resolve_browserd_binary()
            if source is None:
                logger.warning("未找到 browserd 二进制，跳过注入（浏览器镜像不可用）")
                return
            await self._publish_browserd_host_port(container, to_thread)
            # 必须在覆盖二进制之前读旧摘要——注入会把摘要标记文件也一起覆盖成
            # 新值，晚读就永远读到"新==新"，判断不出二进制到底有没有变。
            previous_digest = await self._read_browserd_binary_digest(
                container, to_thread
            )
            digest = await self._inject_browserd_binary(container, source, to_thread)
            await self._inject_chrome_cli(container, to_thread)
            await self._refresh_browser_auth_best_effort(container, to_thread)
            await self._start_browserd_process(
                container, to_thread, digest, previous_digest
            )
            await self._publish_browserd_token(container, to_thread)
        except Exception:
            # browserd 是增值功能，注入/启动失败不应阻断会话创建
            logger.warning("browserd 注入或启动失败，浏览器镜像本次不可用", exc_info=True)

    async def _ensure_browserd_alive(
        self,
        container: docker.models.containers.Container,
        sandbox_type: str = "default",
        *,
        force: bool = False,
    ) -> None:
        """持久容器缓存命中的快路径上确认 browserd 存活，掉了就重新注入/启动。

        补 _ensure_browserd 留下的洞：browserd 被 OOM/容器内重启杀掉后无人自愈。
        成本控制：探测只是一次容器内 curl，结果按容器 id 缓存 BROWSERD_ALIVE_TTL_SEC，
        TTL 内直接返回；探测未通过才走一次完整的 _ensure_browserd（幂等，已在监听
        则跳过启动）。修复失败同样记 TTL，避免 browserd 不可用时每个请求都重试注入。

        ``force=True``（浏览器自愈路径）绕开这层 TTL，直接当作缓存未命中处理：
        容器本身健康、探活也可能通过（browserd 进程仍在跑），但已经实测到宿主
        侧 token 被拒——这层 TTL 只保护"探活"这个判断本身，不保护"端口/token
        文件是不是最新"，而后者才是自愈真正要修的东西（Codex review 指出的真实
        问题：没有这个旁路，60 秒 TTL 内的自愈请求会直接看到缓存命中提前返回，
        探活通过分支的端口/token republish 根本不会执行，重试拿到同一个坏 token）。
        """
        if sandbox_type != "default":
            return
        import asyncio
        import time

        to_thread = asyncio.to_thread
        await self._refresh_browser_auth_best_effort(container, to_thread)
        cache: dict[str, float] | None = getattr(self, "_browserd_alive_until", None)
        if cache is None:
            cache = {}
            self._browserd_alive_until = cache
        key = getattr(container, "id", None) or getattr(container, "short_id", "") or ""
        now = time.monotonic()
        if not force and now < cache.get(key, 0.0):
            return
        alive = False
        try:
            command = (
                f"curl -sf -m 1 http://127.0.0.1:{BROWSERD_PORT}/health "
                ">/dev/null 2>&1"
            )
            with docker_operation_source("containers.exec_run", "probe_browserd"):
                result = await to_thread(
                    container.exec_run,
                    cmd=["sh", "-lc", command],
                    detach=False,
                    workdir=self.CONTAINER_SESSION_DIR,
                )
            alive = getattr(result, "exit_code", None) == 0
        except Exception:
            # 探测本身失败按「不存活」处理，交给 _ensure_browserd 兜底（它内部捕获一切异常）
            alive = False
        if not alive:
            logger.info("browserd 存活探测未通过，触发 self-heal 重新注入/启动")
            await self._ensure_browserd(container, sandbox_type)
        else:
            # 探活通过不代表宿主侧的端口/token 文件还在——tmpfiles 清理或运维
            # 手动删除会让它们消失，之前只有 _ensure_browserd（真正重新拉起/
            # 注入二进制时）才会重新发布，这条健康探针快路径完全不碰它们：
            # 容器里的 browserd 其实一直正常运行，后端代理却因为读不到这两个
            # 文件永远返回 503 或者带着空 token 鉴权失败（appmirrord 那边
            # Codex review 指出的同款问题，见 _docker_appmirrord.py 同名函数）。
            # 这条路径本来就要做一次容器内 exec_run，顺手把发布也做一遍，成本
            # 可忽略（跟 ALIVE_TTL_SEC 一样低频）。
            await self._publish_browserd_host_port(container, to_thread)
            await self._publish_browserd_token(container, to_thread)
        cache[key] = now + BROWSERD_ALIVE_TTL_SEC

    async def _refresh_browser_auth_best_effort(
        self,
        container: docker.models.containers.Container,
        to_thread: Any,
    ) -> None:
        """刷新认证配置失败时只降级浏览器登录态，不影响普通沙箱能力。"""
        try:
            await self._write_browser_auth(container, to_thread)
        except Exception:
            logger.warning("刷新沙箱浏览器登录态失败", exc_info=True)

    async def _write_browser_auth(
        self,
        container: docker.models.containers.Container,
        to_thread: Any,
    ) -> None:
        """把当前用户认证状态写入 browserd 私有配置，不经过命令参数或应用环境。"""
        resolver = getattr(self, "_browser_auth_resolver", None)
        if not callable(resolver):
            return
        raw = resolver()
        if not isinstance(raw, Mapping):
            return
        token = str(raw.get("token") or "").strip()
        urls = [
            str(value).strip()
            for value in raw.get("urls", [])
            if isinstance(value, str) and value.strip()
        ]
        if not urls:
            return
        cookie_name = str(raw.get("cookie_name") or "").strip()
        cookie_path = str(raw.get("cookie_path") or "").strip()
        if not cookie_name or not cookie_path:
            return
        payload = json.dumps(
            {
                "token": token,
                "cookie_name": cookie_name,
                "cookie_path": cookie_path,
                "urls": urls,
            },
            ensure_ascii=False,
        ).encode()
        cache_key = (
            str(getattr(container, "id", "") or "")
            or str(getattr(container, "short_id", "") or "")
            or f"object:{id(container)}"
        )
        if payload == _browser_auth_payloads.get(cache_key):
            return
        archive = io.BytesIO()
        with tarfile.open(fileobj=archive, mode="w") as tar:
            directory = tarfile.TarInfo(".blade")
            directory.type = tarfile.DIRTYPE
            directory.mode = 0o700
            tar.addfile(directory)
            info = tarfile.TarInfo(".blade/browser-auth.json")
            info.size = len(payload)
            info.mode = 0o600
            tar.addfile(info, io.BytesIO(payload))
        archive.seek(0)
        with docker_operation_source("containers.put_archive", "write_browser_auth"):
            await to_thread(container.put_archive, "/root", archive.getvalue())
        _browser_auth_payloads[cache_key] = payload

    async def _publish_browserd_host_port(
        self,
        container: docker.models.containers.Container,
        to_thread: Any,
    ) -> None:
        """从 docker 探测 9223 的宿主端口并落盘到**宿主侧**文件（沙盒不可达），供后端代理读取。"""
        await to_thread(container.reload)
        ports = (container.attrs.get("NetworkSettings", {}) or {}).get("Ports", {}) or {}
        mapping = ports.get(f"{BROWSERD_PORT}/tcp") or []
        host_port = next((m.get("HostPort") for m in mapping if m.get("HostPort")), None)
        if not host_port:
            logger.warning("未能探测到 browserd 宿主端口映射（9223/tcp 未发布）")
            return
        browserd_port_file(self._session_id).write_text(str(int(host_port)))
        # 用户键才是权威的一份（read_browserd_host_port 优先读它）：持久沙盒按
        # 用户共享，容器重建后所有会话都靠它拿到新端口；会话键仅留给无 user_id
        # 的兜底路径。
        user_id = getattr(self, "_user_id", "") or ""
        if user_id:
            browserd_port_file(user_port_key(user_id)).write_text(str(int(host_port)))
            browserd_dormant_file(user_id).unlink(missing_ok=True)
        logger.info("browserd 宿主端口: %s -> 沙盒 9223", host_port)

    async def _publish_browserd_token(
        self,
        container: docker.models.containers.Container,
        to_thread: Any,
    ) -> None:
        """从沙盒内读出 browserd 生成的鉴权 token，落盘宿主侧供后端代理使用。

        token 文件由 browserd 启动时生成（已在运行则复用既有文件），刚启动时
        可能还没写完，带几次短重试。读不到只降级告警——browserd 会拒绝无 token
        的非 loopback 请求，镜像面板将不可用，但不阻断会话。
        """
        import asyncio

        token = ""
        for _ in range(5):
            with docker_operation_source("containers.exec_run", "read_browserd_token"):
                result = await to_thread(
                    container.exec_run,
                    cmd=["cat", BROWSERD_TOKEN_CONTAINER_PATH],
                    detach=False,
                    workdir=self.CONTAINER_SESSION_DIR,
                )
            if getattr(result, "exit_code", None) == 0:
                token = (getattr(result, "output", b"") or b"").decode(errors="replace").strip()
                if token:
                    break
            await asyncio.sleep(0.2)
        if not token:
            logger.warning("未能读到 browserd 鉴权 token，镜像代理将被 browserd 拒绝")
            return
        for key in filter(None, (self._session_id, self._token_user_key())):
            path = browserd_token_file(key)
            path.write_text(token)
            path.chmod(0o600)

    def _token_user_key(self) -> str | None:
        user_id = getattr(self, "_user_id", "") or ""
        return user_port_key(user_id) if user_id else None

    def _resolve_browserd_binary(self) -> Path | None:
        default_path = resolve_browserd_binary()
        return (
            default_path
            if default_path is not None and default_path.is_file()
            else None
        )

    async def _read_browserd_binary_digest(
        self,
        container: docker.models.containers.Container,
        to_thread: Any,
    ) -> str | None:
        """读容器里当前的摘要标记文件——代表"正在跑的这份 browserd 进程是用
        哪份二进制内容启动的"。必须在这次注入覆盖它之前调用，否则读到的就是
        本次要写入的新值，判断不出二进制到底有没有变化。容器是全新的（第一次
        创建）或者标记文件不存在时返回 None。
        """
        try:
            with docker_operation_source(
                "containers.exec_run", "read_browserd_binary_digest"
            ):
                result = await to_thread(
                    container.exec_run,
                    cmd=["cat", BROWSERD_BINARY_DIGEST_CONTAINER_PATH],
                    detach=False,
                    workdir=self.CONTAINER_SESSION_DIR,
                )
        except Exception:
            return None
        if getattr(result, "exit_code", None) != 0:
            return None
        output = (getattr(result, "output", b"") or b"").decode(errors="replace").strip()
        return output or None

    async def _inject_browserd_binary(
        self,
        container: docker.models.containers.Container,
        source: Path,
        to_thread: Any,
    ) -> str:
        """注入二进制，返回它的内容摘要——连同一份摘要标记文件一起放进沙盒，
        供 _start_browserd_process 判断这次注入的二进制是不是跟容器里已经在
        跑的那份不一样（后端镜像升级、旧持久沙盒还活着这个场景）。
        """
        def build_archive() -> tuple[str, bytes]:
            data = source.read_bytes()
            digest = hashlib.sha256(data).hexdigest()
            archive = io.BytesIO()
            info = tarfile.TarInfo("blade-browserd")
            info.size = len(data)
            info.mode = 0o755
            digest_bytes = digest.encode()
            digest_info = tarfile.TarInfo(".blade-browserd.sha256")
            digest_info.size = len(digest_bytes)
            digest_info.mode = 0o644
            with tarfile.open(fileobj=archive, mode="w") as tar:
                tar.addfile(info, io.BytesIO(data))
                tar.addfile(digest_info, io.BytesIO(digest_bytes))
            archive.seek(0)
            return digest, archive.getvalue()

        digest, archive_data = await to_thread(build_archive)
        with docker_operation_source("containers.put_archive", "install_browserd"):
            await to_thread(container.put_archive, "/usr/local/bin", archive_data)
        logger.info("已安装 browserd 到沙盒: source=%s", source)
        return digest

    async def _inject_chrome_cli(
        self,
        container: docker.models.containers.Container,
        to_thread: Any,
    ) -> None:
        """注入 chrome CLI（Python 单文件，驱动沙盒预装 Playwright，无需构建）。

        与 browserd 同时机注入；缺失只降级（LLM 少一只手，镜像照常）。
        """
        source = resolve_chrome_cli_script()
        if source is None or not source.is_file():
            logger.warning("未找到 chrome CLI 脚本，跳过注入（LLM 浏览器操作不可用）")
            return

        def build_archive() -> bytes:
            data = source.read_bytes()
            archive = io.BytesIO()
            info = tarfile.TarInfo("chrome")
            info.size = len(data)
            info.mode = 0o755
            with tarfile.open(fileobj=archive, mode="w") as tar:
                tar.addfile(info, io.BytesIO(data))
            archive.seek(0)
            return archive.getvalue()

        archive_data = await to_thread(build_archive)
        with docker_operation_source("containers.put_archive", "install_chrome_cli"):
            await to_thread(container.put_archive, "/usr/local/bin", archive_data)
        logger.info("已安装 chrome CLI 到沙盒: source=%s", source)

    def _browserd_env(self) -> dict[str, str] | None:
        """登录态持久化开启时下发给 browserd 的环境变量；关闭时 None（临时 profile）。

        TTL 语义对齐 browserd：配置空/0 = 永不过期，显式传 "0"（不传的话 Go 侧
        会落到自己的 168h 默认值，与「空=不过期」相悖）。
        """
        if not getattr(self._config, "browser_persist_profile", False):
            return None
        ttl = str(getattr(self._config, "browser_profile_ttl", "168h") or "").strip()
        return {
            "BROWSERD_PROFILE": BROWSERD_PROFILE_CONTAINER_PATH,
            "BROWSERD_PROFILE_TTL": ttl if ttl not in ("", "0") else "0",
        }

    async def _start_browserd_process(
        self,
        container: docker.models.containers.Container,
        to_thread: Any,
        digest: str,
        previous_digest: str | None,
    ) -> None:
        # 幂等启动：已在监听则退出；否则 nohup 后台起。browserd 自身惰性拉 Chrome，
        # 空转时只是个几 MB 的 HTTP server。
        #
        # 真实复现过的坑（appmirrord 同款，见 _docker_appmirrord.py）：这条幂等
        # 判断只看"端口有没有人在监听"，不看监听的是不是这次刚注入的这份二
        # 进制——后端镜像升级后，用户的持久沙盒容器还活着，新二进制 put_archive
        # 进去了，但旧进程仍在监听同一个端口，健康检查照样通过，新二进制永远
        # 没有机会真正跑起来，镜像升级里对 browserd 的修复只能等进程/容器碰巧
        # 死掉才会生效。digest 跟这次实际落盘的二进制内容摘要一起注入到容器里
        # （见 _inject_browserd_binary），跟上一次落盘时留下的 previous_digest
        # 一比对：不一样就说明二进制真的换了，先杀掉可能还在跑的旧进程再起
        # 新的。这会打断用户当时正开着的浏览器镜像会话（标签页/登录态持久化
        # 关闭时的临时状态），是刻意的取舍——新镜像带的修复要真的生效，比保留
        # 一次镜像升级窗口期内的浏览器会话更重要；登录态持久化开启时 profile
        # 落在挂载卷上不受影响，重启后能接着用。
        if previous_digest != digest:
            # 真实复现过的另一个坑（appmirrord 同款）：这整条 command 字符串是
            # 当 sh -lc 的参数传下去的，调用它的这个 sh 进程自己的完整命令行里
            # 也字面包含了 BROWSERD_CONTAINER_PATH 这个路径（pkill 的匹配参数
            # 本身就在这条命令行里）。pkill -f 拿模式去匹配"进程的完整命令行"，
            # 不加锚定的话这个 sh 自己也会被匹配上、在跑到后面的 nohup 之前就
            # 被杀掉，browserd 直接停摆。用 ^ 锚定到命令行开头：真正的目标进程
            # 命令行以 BROWSERD_CONTAINER_PATH 本身开头，调用者 sh 的命令行开头
            # 是 sh/-lc，锚定后精确只打中前者。
            # pkill 只负责发一次信号，不等目标进程真正退出、让出它占用的端口——
            # SIGKILL 投递和内核真正回收该进程（含它的监听 socket）之间有一段
            # 短暂窗口，紧跟着起的新进程可能在旧进程还没真正让出端口时就抢着
            # bind，直接 EADDRINUSE 退出（appmirrord 同款，见 _docker_appmirrord.py）。
            #
            # 不能一上来就 SIGKILL：browserd 的 recordShutdownHook（main.go）只在
            # 收到 SIGTERM/SIGINT 时才会先封盘所有正在跑的 chrome record 再退出，
            # SIGKILL 拦不住这个钩子——录到一半的帧随临时目录一起消失，agent 拿
            # 不到任何文件（Codex review 指出）。先发不带 -9 的 pkill（SIGTERM），
            # 给足预算等它自己收尾：封盘要跑 ffmpeg 拼接/编码，record.go
            # BROWSERD_RECORD_MAX 默认允许单次录制最长 10 分钟、约 10fps 抽帧，
            # finalize() 同步转码全部帧，没有任何机制保证这个过程能在几秒内
            # 完成——之前给的 8 秒预算在沙盒负载高、录制时长接近上限时明显不够，
            # 会在 ffmpeg 还在跑的时候直接 SIGKILL 掉，录了一半的内容随启动清理
            # 一起被删掉，整段录制全部丢失（Codex review 指出，是上一版"给 8
            # 秒"这个数值本身不够的问题，不是"要不要等"的问题）。预算改成跟
            # BROWSERD_RECORD_MAX 的上限对齐（10 分钟，3000×200ms）——没有正在
            # 录制、或者录制很快就封盘完的场景不受影响：pgrep 探测到进程已经
            # 退出就立刻 break，不会真的等满整个预算，只有确实卡在长时间 ffmpeg
            # 编码时才会用到这个更大的上限。旧版本 browserd 不认 SIGTERM 时走
            # 默认行为（立即终止，同 SIGKILL 效果），同样在第一轮就会 break。
            # 预算耗尽后仍然活着（比如进程真的卡死，不是在正常编码）才兜底补一次
            # 真正的 SIGKILL，再给 1 秒确认。
            restart_prefix = (
                f'pkill -f "^{BROWSERD_CONTAINER_PATH}" >/dev/null 2>&1; '
                f'for i in $(seq 1 3000); do pgrep -f "^{BROWSERD_CONTAINER_PATH}" '
                f">/dev/null 2>&1 || break; sleep 0.2; done; "
                f'pkill -9 -f "^{BROWSERD_CONTAINER_PATH}" >/dev/null 2>&1; '
                f'for i in $(seq 1 10); do pgrep -f "^{BROWSERD_CONTAINER_PATH}" '
                f">/dev/null 2>&1 || break; sleep 0.1; done; "
            )
        else:
            restart_prefix = (
                f"if curl -sf -m 1 http://127.0.0.1:{BROWSERD_PORT}/health "
                ">/dev/null 2>&1; then exit 0; fi; "
            )
        command = restart_prefix + "(nohup {bin} >{log} 2>&1 </dev/null &)".format(
            bin=BROWSERD_CONTAINER_PATH,
            log=BROWSERD_LOG_PATH,
        )
        # 上面等旧进程死透只是缩小竞态窗口，不是消除——新进程起来之后，用一段
        # 短轮询把这条 shell 命令的退出码变成"新进程到底起没起来"的真实信号
        # （appmirrord 同款）。
        command += (
            "; for i in $(seq 1 20); do "
            f"curl -sf -m 1 http://127.0.0.1:{BROWSERD_PORT}/health "
            ">/dev/null 2>&1 && exit 0; sleep 0.1; done; exit 1"
        )
        with docker_operation_source("containers.exec_run", "start_browserd"):
            result = await to_thread(
                container.exec_run,
                cmd=["sh", "-lc", command],
                detach=False,
                environment=self._browserd_env(),
                workdir=self.CONTAINER_SESSION_DIR,
            )
        exit_code = getattr(result, "exit_code", None)
        if exit_code not in (0, None):
            output = getattr(result, "output", b"")
            logger.warning("browserd 启动返回非零: exit=%s output=%r", exit_code, output)
