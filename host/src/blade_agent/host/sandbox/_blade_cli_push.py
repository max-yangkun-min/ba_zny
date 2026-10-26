"""blade-agent 启动时向 blade-sandbox-service 推送 blade CLI 二进制。

file-daemon 快路径（daemon_socket_root/blade_cli_binary_path）原来要求运维手动
把 blade CLI 二进制放到 blade-sandbox-service 所在机器上的固定路径——真机复现过
的真实故障：blade-agent 镜像每次重新构建，镜像里的 blade 二进制（版本号/commit
会变）就会跟运维手动同步的那份静态文件对不上，292 天前推的旧版本会一直被
daemon_socket_root 只读 bind mount 进新沙盒容器，直到有人想起来手动重新同步。

跟内置 skill 推送（``_builtin_skill_push.py``）同一个模型：blade-agent 是内容
权威来源，主动推 + 指纹核对，Sandbox Service 自己从不去抓。
"""

from __future__ import annotations

import hashlib
import logging
from pathlib import Path

from ._blade_sandbox_client import BladeSandboxGrpcClient
from ._docker_threads import sandbox_support_to_thread
from ._service_publish_lock import service_publish_lock
from ._runtime_assets import binary_for_architecture

logger = logging.getLogger(__name__)

def _fingerprint(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


async def push_blade_cli_if_needed(
    client: BladeSandboxGrpcClient, binary_path: Path, lock_path: Path | None = None,
    *, known_architecture: str | None = None,
) -> str | None:
    """Publishing is best effort only after the destination architecture is known."""
    architecture = known_architecture
    try:
        if not await sandbox_support_to_thread(binary_path.is_file):
            logger.warning("blade CLI 二进制不存在，跳过推送: %s", binary_path)
            return architecture
        async with service_publish_lock(lock_path):
            data = await sandbox_support_to_thread(binary_path.read_bytes)
            fingerprint = _fingerprint(data)
            reconcile = await client.reconcile_blade_cli(fingerprint)
            architecture = getattr(reconcile, "runtime_architecture", "") or architecture
            selected = await sandbox_support_to_thread(binary_for_architecture, binary_path, architecture or "")
            if selected != binary_path:
                data = await sandbox_support_to_thread(selected.read_bytes)
                fingerprint = _fingerprint(data)
                reconcile = await client.reconcile_blade_cli(fingerprint)
            if not reconcile.needs_push:
                logger.debug("blade CLI 指纹与远端一致，跳过推送: %s", fingerprint)
                return architecture
            await client.push_blade_cli(data, fingerprint)
            logger.info("已推送 blade CLI 二进制到 blade-sandbox-service: fingerprint=%s", fingerprint)
            return architecture
    except RuntimeError:
        # An incompatible native executable cannot be repaired by a slow path.
        raise
    except Exception as exc:
        if not architecture:
            raise RuntimeError("BSS destination runtime architecture is unavailable; retry preparation") from exc
        logger.warning(
            "blade CLI 推送失败（gRPC），file-daemon 快路径本次可能不可用（自动降级到慢路径，不影响正确性）",
            exc_info=True,
        )
    return architecture
