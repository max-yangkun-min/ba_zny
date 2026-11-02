"""Phone component publication and preparation through the assigned BSS node.

Phone assets remain owned by BA. Container lookup and execution use BSS;
there is no host Docker provider or parallel Docker injection path.
"""

from __future__ import annotations

import logging
import time
from typing import TYPE_CHECKING

from .asset_state import SandboxAsset
from .mobiled import resolve_scrcpy_server
from .mobiled import (
    MOBILED_ALIVE_TTL_SEC,
    MOBILED_CONTROL_PORT,
    MOBILED_LOG_PATH,
    MOBILED_SCRCPY_SERVER_PATH,
    MOBILED_TOKEN_CONTAINER_PATH,
    MobiledEndpoint,
    _mobiled_token_memo,
    forget_mobiled_token,
)
from ._grpc_assets import put_assets_if_changed

if TYPE_CHECKING:
    from .sandbox_service_provider import SandboxServiceProvider

logger = logging.getLogger(__name__)

_MOBILED_DEST = "/usr/local/bin"
_MOBILED_CONTAINER_PATH = f"{_MOBILED_DEST}/blade-mobiled"


class GrpcMobiledController:
    """mobiled 在 ``SandboxServiceProvider`` 场景下的注入/启动/探活控制器。

    每个 provider 实例配一个 controller，缓存自己的存活探测 TTL（与 docker 版
    挂在 provider 实例上的语义一致）。token 记忆沿用
    ``mobiled._mobiled_token_memo``，代理与准备流程共享同一份字典。

    方法一律要求调用方已经拿到 ``container_id``：``_ensure_container`` 自己就是
    本类的主要调用方，反过来调用它会重入死循环。
    """

    def __init__(self, provider: SandboxServiceProvider) -> None:
        self._provider = provider
        self._alive_until: float = 0.0

    async def ensure(self, container_id: str, *, sandbox_type: str = "default") -> None:
        """注入 + 启动 mobiled。幂等，只在 default 沙盒里跑。"""
        if sandbox_type != "default":
            return
        try:
            architecture = getattr(self._provider, "_runtime_architecture", None)
            if architecture not in ("amd64", "arm64"):
                logger.warning("phone capability unavailable: destination architecture is unknown")
                return
            # Resolve on the support path; all writes and startup run through BSS.
            from . import sandbox_service_provider as ssp_module

            binary = ssp_module.resolve_mobiled_binary()
            if binary is None:
                logger.warning("未找到 mobiled 二进制，跳过注入（手机连接不可用）")
                return
            from ._runtime_assets import binary_for_architecture
            from .blocking_io import sandbox_support_to_thread
            binary = await sandbox_support_to_thread(binary_for_architecture, binary, architecture)
            assets = [SandboxAsset("blade-mobiled", binary, 0o755)]
            from pathlib import Path

            from .component_assets import resolve_phone_cli_script

            phone_cli = resolve_phone_cli_script()
            if phone_cli is not None and Path(phone_cli).is_file():
                assets.append(SandboxAsset("phone-devices", Path(phone_cli), 0o755))
            # scrcpy-server 不进镜像：它是 scrcpy 官方发布的 jar，七百多 KB，
            # 放仓库里既不该进 git、也会跟 scrcpy 版本各走各的。跟 mobiled
            # 一起注入，缺了只是没有画面，adb 通路不受影响。
            scrcpy = resolve_scrcpy_server()
            if scrcpy is not None:
                assets.append(SandboxAsset("scrcpy-server", scrcpy, 0o644))
            else:
                logger.warning(
                    "未找到 scrcpy-server，手机画面预览不可用（adb 不受影响）"
                )
            _, expected, present = await put_assets_if_changed(
                self._provider,
                container_id,
                assets=assets,
                dest=_MOBILED_DEST,
                label="mobiled",
            )
            digest = expected[_MOBILED_CONTAINER_PATH].digest
            previous = present.get(_MOBILED_CONTAINER_PATH)
            previous_digest = previous.digest if previous is not None else None
            token = self._mobiled_token()
            await self._write_token(container_id, token)
            await self._write_adb_key(container_id)
            await self._start_process(container_id, digest, previous_digest)
            forget_mobiled_token(container_id)
        except Exception:
            logger.warning(
                "mobiled 注入或启动失败（gRPC），手机连接本次不可用", exc_info=True
            )

    async def ensure_alive(
        self, container_id: str, *, sandbox_type: str = "default", force: bool = False
    ) -> None:
        """缓存命中的快路径上确认 mobiled 存活，掉了就重新注入/启动。"""
        if sandbox_type != "default":
            return
        now = time.monotonic()
        if force:
            forget_mobiled_token(container_id)
        elif now < self._alive_until:
            return
        alive = False
        try:
            result = await self._provider._exec_on(
                container_id,
                f"curl -sf -m 1 http://127.0.0.1:{MOBILED_CONTROL_PORT}/healthz >/dev/null 2>&1",
                cwd="/",
                timeout=10.0,
            )
            alive = result.exit_code == 0
        except Exception:
            alive = False
        if not alive:
            logger.info("mobiled 存活探测未通过（gRPC），触发自愈重新注入/启动")
            await self.ensure(container_id, sandbox_type=sandbox_type)
        self._alive_until = now + MOBILED_ALIVE_TTL_SEC

    async def resolve_endpoint(
        self, container_id: str, host_port: int
    ) -> MobiledEndpoint | None:
        """按需推导 (容器 ID, 宿主端口, token)，不落盘。

        host_port 由调用方传入——它来自 EnsureRunningResponse，不需要这里再
        单独问一次。
        """
        if not host_port:
            return None
        token = _mobiled_token_memo.get(container_id)
        if token is None:
            token = await self._read_token(container_id)
            if token:
                _mobiled_token_memo[container_id] = token
        return MobiledEndpoint(
            container_id=container_id, host_port=host_port, token=token
        )

    # ------------------------------------------------------------ 内部实现

    def _mobiled_token(self) -> str:
        import secrets

        value = str(getattr(self, "_mobiled_token_value", "") or "")
        if value:
            return value
        value = secrets.token_urlsafe(32)
        self._mobiled_token_value = value
        return value

    async def _write_token(self, container_id: str, token: str) -> None:
        # 通过 shell 写而不是 WriteFile：FileService 的权限模型不保证 0600，
        # token 是凭据，用 umask 压住更可靠。
        quoted = "'" + token.replace("'", "'\\''") + "'"
        command = f"umask 077 && printf '%s' {quoted} > {MOBILED_TOKEN_CONTAINER_PATH}"
        await self._provider._exec_on(container_id, command, cwd="/", timeout=10.0)

    async def _write_adb_key(self, container_id: str) -> None:
        """把沙盒 adb 对手机认证用的密钥放进容器。

        手机认的是这把 key，所以它必须跨沙盒稳定——写进去之后就一直是同一个用户
        的那一对。密钥由 BA 从用户的 ``phone.adb_key`` 取，容器只是落盘；
        拿不到就跳过，让 adb 自己生成一把临时的（能连，只是手机每次都会问一次）。
        """
        keypair = self._provider_adb_keypair()
        if keypair is None:
            return
        private_pem, public_b64 = keypair
        quoted_priv = "'" + private_pem.replace("'", "'\\''") + "'"
        quoted_pub = "'" + public_b64.replace("'", "'\\''") + "'"
        # adb 要求私钥 0600，否则拒绝加载；目录同理，用 umask 一次压住两者。
        command = (
            "umask 077 && mkdir -p /root/.android && "
            f"printf '%s' {quoted_priv} > /root/.android/adbkey && "
            f"printf '%s blade-agent\n' {quoted_pub} > /root/.android/adbkey.pub && "
            "chmod 600 /root/.android/adbkey"
        )
        await self._provider._exec_on(container_id, command, cwd="/", timeout=10.0)

    def _provider_adb_keypair(self) -> tuple[str, str] | None:
        getter = getattr(self._provider, "_adb_keypair", None)
        return getter() if getter is not None else None

    async def _start_process(
        self, container_id: str, digest: str, previous_digest: str | None
    ) -> None:
        if previous_digest != digest:
            restart_prefix = (
                f'pkill -f "^{_MOBILED_CONTAINER_PATH}" >/dev/null 2>&1; '
                f'for i in $(seq 1 50); do pgrep -f "^{_MOBILED_CONTAINER_PATH}" '
                f">/dev/null 2>&1 || break; sleep 0.2; done; "
                f'pkill -9 -f "^{_MOBILED_CONTAINER_PATH}" >/dev/null 2>&1; '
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
            bin=_MOBILED_CONTAINER_PATH,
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
        result = await self._provider._exec_on(
            container_id, command, cwd="/", timeout=15.0
        )
        if result.exit_code not in (0, None):
            logger.warning(
                "mobiled 启动返回非零（gRPC）: exit=%s output=%r",
                result.exit_code,
                result.output,
            )

    async def _read_token(self, container_id: str) -> str | None:
        try:
            result = await self._provider._exec_on(
                container_id,
                f"cat {MOBILED_TOKEN_CONTAINER_PATH}",
                cwd="/",
                timeout=5.0,
            )
        except Exception:
            logger.debug("读取 mobiled token 失败（gRPC）", exc_info=True)
            return None
        if result.exit_code != 0:
            return None
        token = result.output.strip()
        return token or None
