"""通过 SandboxServiceProvider 的 gRPC 原语在沙盒内注入并启动 blade-browserd。

跟 ``_docker_browserd.DockerBrowserdMixin`` 是同一个产品语义的两份独立实现——
原版直接用 docker-py 的 ``container.exec_run``/``container.put_archive``，这里
换成 ``ExecService``/``FileService`` 的 gRPC 调用。两边故意不共享同一个类：
``DockerBrowserdMixin`` 的方法签名硬编码 ``docker.models.containers.Container``
参数，且依赖 mixin 宿主提供 ``_config``/``_session_id``/``CONTAINER_SESSION_DIR``
这些 ``DockerSandboxProvider`` 专属属性，``SandboxServiceProvider`` 没有这些；
真正会因为"两份实现"而分叉走样的核心算法（探测命令、摘要比对）是共享的，直接
复用 ``_docker_assets`` 里已经抽出来、跟 docker 无关的纯函数
（``_probe_command``/``_parse_probe``/``host_asset_digest``），不重新发明一遍。

跟 docker 版一样的取舍：browserd 是增值能力，注入/启动失败降级为 warning，
不阻断沙盒本身的创建/复用。
"""

from __future__ import annotations

import logging
import time
from pathlib import Path
from typing import TYPE_CHECKING

from ._docker_assets import SandboxAsset
from ._grpc_assets import put_assets_if_changed
from ._docker_browserd import (
    BROWSERD_ALIVE_TTL_SEC,
    BROWSERD_CONTAINER_PATH,
    BROWSERD_LOG_PATH,
    BROWSERD_PORT,
    BROWSERD_TOKEN_CONTAINER_PATH,
    BrowserdEndpoint,
    _browserd_token_memo,
    forget_browserd_token,
)
from ._docker_provider_utils import resolve_browserd_binary, resolve_chrome_cli_script
from ._runtime_assets import binary_for_architecture
from ._docker_threads import sandbox_support_to_thread

if TYPE_CHECKING:
    from .sandbox_service_provider import SandboxServiceProvider

logger = logging.getLogger(__name__)

_BROWSERD_DEST = "/usr/local/bin"


class GrpcBrowserdController:
    """browserd 在 ``SandboxServiceProvider`` 场景下的注入/启动/探活控制器。

    每个 ``SandboxServiceProvider`` 实例配一个 controller，缓存自己的存活探测
    TTL——不是全局单例，跟 ``DockerBrowserdMixin`` 挂在 provider 实例上的语义
    一致。token 记忆沿用 ``_docker_browserd._browserd_token_memo``（按容器 ID
    键，两条 provider 路径共享同一份内存字典），保证 ``forget_browserd_token()``
    这类跨路径的失效调用（session_browser.py 的自愈逻辑）对两条路径都生效。

    这里的方法一律要求调用方已经拿到 ``container_id``（不会反过来调用
    ``provider._ensure_container()``）——``SandboxServiceProvider._ensure_container``
    自己就是这个 controller 的主要调用方，在它拿到 container_id、还没返回之前
    调用本类方法，走 ``_ensure_container()`` 会重入死循环。
    """

    def __init__(self, provider: SandboxServiceProvider) -> None:
        self._provider = provider
        self._alive_until: float = 0.0

    async def ensure(self, container_id: str, *, sandbox_type: str = "default") -> None:
        """注入 + 启动 browserd。幂等，只在 default 沙盒里跑（跟 docker 版
        `_ensure_browserd` 同样的限定：镜像面板、chrome 命令都只在 default
        沙盒里，代理推导端点时也只认 default 容器）。
        """
        if sandbox_type != "default":
            return
        try:
            binary = resolve_browserd_binary()
            if binary is None:
                logger.warning("未找到 browserd 二进制，跳过注入（浏览器镜像不可用）")
                return
            binary = await sandbox_support_to_thread(binary_for_architecture, binary, getattr(self._provider, "_runtime_architecture", "") or "")
            assets = [SandboxAsset("blade-browserd", binary, 0o755)]
            chrome = resolve_chrome_cli_script()
            if chrome is not None and Path(chrome).is_file():
                assets.append(SandboxAsset("chrome", Path(chrome), 0o755))
            else:
                logger.warning("未找到 chrome CLI 脚本，跳过注入（LLM 浏览器操作不可用）")

            _, expected, present = await put_assets_if_changed(
                self._provider, container_id, assets=assets, dest=_BROWSERD_DEST, label="browserd"
            )
            target = f"{_BROWSERD_DEST}/blade-browserd"
            digest = expected[target].digest
            previous = present.get(target)
            previous_digest = previous.digest if previous is not None else None
            await self._start_process(container_id, digest, previous_digest)
            forget_browserd_token(container_id)
        except Exception:
            logger.warning("browserd 注入或启动失败（gRPC），浏览器镜像本次不可用", exc_info=True)

    async def ensure_alive(
        self, container_id: str, *, sandbox_type: str = "default", force: bool = False
    ) -> None:
        """持久容器缓存命中快路径上确认 browserd 存活，掉了就重新注入/启动。

        跟 docker 版 `_ensure_browserd_alive` 同样的 TTL 语义：探测只是一次容器内
        curl，结果按容器 ID 缓存 BROWSERD_ALIVE_TTL_SEC，TTL 内直接返回。
        ``force=True``（浏览器自愈路径）绕开这层 TTL 重新探活，并忘掉记住的 token。
        """
        if sandbox_type != "default":
            return
        now = time.monotonic()
        if force:
            forget_browserd_token(container_id)
        elif now < self._alive_until:
            return
        alive = False
        try:
            result = await self._provider._exec_on(
                container_id,
                f"curl -sf -m 1 http://127.0.0.1:{BROWSERD_PORT}/health >/dev/null 2>&1",
                cwd="/",
                timeout=10.0,
            )
            alive = result.exit_code == 0
        except Exception:
            alive = False
        if not alive:
            logger.info("browserd 存活探测未通过（gRPC），触发 self-heal 重新注入/启动")
            await self.ensure(container_id, sandbox_type=sandbox_type)
        self._alive_until = now + BROWSERD_ALIVE_TTL_SEC

    async def resolve_endpoint(
        self, container_id: str, host_port: int
    ) -> BrowserdEndpoint | None:
        """跟 docker 版 `resolve_browserd_endpoint` 同样的语义：端口/token 都从
        "正在跑的容器"按需推导，不落盘。host_port 由调用方（SandboxServiceProvider）
        传入——它来自 EnsureRunningResponse.browserd_host_port，不需要这里再单独
        问一次。
        """
        if not host_port:
            return None
        token = _browserd_token_memo.get(container_id)
        if token is None:
            token = await self._read_token(container_id)
            if token:
                _browserd_token_memo[container_id] = token
        return BrowserdEndpoint(container_id=container_id, host_port=host_port, token=token)

    # ------------------------------------------------------------ 内部实现

    async def _start_process(
        self, container_id: str, digest: str, previous_digest: str | None
    ) -> None:
        """跟 docker 版 `_start_browserd_process` 完全同一套 shell 命令（pkill 优雅
        重启窗口、health 轮询确认）——只是执行手段换成 `_exec_on` 而不是
        `container.exec_run`，命令文本原样照抄，不重新设计这套已经踩过坑改对的
        时序（见 _docker_browserd.py 里对这段命令逐行的详细注释）。
        """
        if previous_digest != digest:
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
            bin=BROWSERD_CONTAINER_PATH, log=BROWSERD_LOG_PATH
        )
        command += (
            "; for i in $(seq 1 20); do "
            f"curl -sf -m 1 http://127.0.0.1:{BROWSERD_PORT}/health "
            ">/dev/null 2>&1 && exit 0; sleep 0.1; done; exit 1"
        )
        result = await self._provider._exec_on(container_id, command, cwd="/", timeout=15.0)
        if result.exit_code not in (0, None):
            logger.warning(
                "browserd 启动返回非零（gRPC）: exit=%s output=%r", result.exit_code, result.output
            )

    async def _read_token(self, container_id: str) -> str | None:
        try:
            result = await self._provider._exec_on(
                container_id, f"cat {BROWSERD_TOKEN_CONTAINER_PATH}", cwd="/", timeout=5.0
            )
        except Exception:
            logger.debug("读取 browserd token 失败（gRPC）", exc_info=True)
            return None
        if result.exit_code != 0:
            return None
        token = result.output.strip()
        return token or None
