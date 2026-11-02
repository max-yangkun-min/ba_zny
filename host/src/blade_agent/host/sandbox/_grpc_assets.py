"""Publish BA business assets via BSS, skipping unchanged content and modes.

Runtime components are immutable node assets; BA publishes only its business
adapters and optional phone components through these file/exec primitives.
"""

from __future__ import annotations

import asyncio
import logging
from typing import TYPE_CHECKING, Sequence
from collections.abc import Awaitable, Callable

from .asset_state import (
    FileState,
    SandboxAsset,
    _parse_probe,
    _probe_command,
    host_asset_digest,
)
from .blocking_io import sandbox_support_to_thread

if TYPE_CHECKING:
    from .sandbox_service_provider import SandboxServiceProvider

logger = logging.getLogger(__name__)

_asset_upload_semaphore = asyncio.Semaphore(2)


async def prepare_optional(name: str, operation: Callable[[], Awaitable[object]]) -> bool:
    """Failure belongs to this preparation only; base RPCs retain their own
    authentication/ownership checks. Cancellation still propagates. No tool
    command is retried and no alternate node/credential is selected.
    """
    try:
        await operation()
        return True
    except Exception as error:
        logger.warning("optional sandbox capability %s unavailable: %s", name, error)
        return False


async def file_states(
    provider: SandboxServiceProvider, container_id: str, paths: Sequence[str]
) -> dict[str, FileState]:
    if not paths:
        return {}
    try:
        result = await provider._exec_on(
            container_id, _probe_command(paths), cwd="/", timeout=10.0
        )
    except Exception:
        logger.debug("容器内文件状态读取失败（gRPC），按需重新注入", exc_info=True)
        return {}
    return _parse_probe(result.output.encode("utf-8", errors="replace"))


async def put_assets_if_changed(
    provider: SandboxServiceProvider,
    container_id: str,
    *,
    assets: Sequence[SandboxAsset],
    dest: str,
    label: str,
) -> tuple[bool, dict[str, FileState], dict[str, FileState]]:
    """按摘要比对跳过已一致的资产；否则逐文件 WriteFile + chmod。

    返回 (是否真的上传过, expected, present)——跟 docker 版 InjectionOutcome
    携带的信息一致，调用方（比如 browserd）需要 expected/present 里的摘要来判断
    "这次内容是不是真的变了"，不只是"有没有上传"。

    真机复现过的真实故障：`blade` 这个资产也可能是 blade-sandbox-service 自己
    通过 daemon_socket_root/blade_cli_binary_path 只读挂载到同一目标路径的
    （file-daemon 快路径需要，见 internal/lifecycle/manager.go::daemonMounts）。
    这种情况下内容（digest）其实一致，只是宿主机那份二进制的原始文件权限位
    （比如 0775）跟这里写死的期望 mode（0755）不完全一样——按"digest+mode 都要
    一致才算已装好"的旧判据会误判成"需要重装"，而这个路径是只读 bind mount，
    任何写入尝试都会拿到 "device or resource busy"（unlinkat 一个 bind mount
    住的 inode）直接炸穿整个 _ensure_container。只要内容对，mode 不一致不该
    阻断沙盒创建——先尝试补 chmod（万一目标本来就可写，把 mode 修正是有意义的），
    chmod 失败就说明这是个只读挂载源，降级为警告，不是致命错误。
    """
    base = dest.rstrip("/")
    expected = {
        f"{base}/{a.name}": FileState(
            digest=host_asset_digest(a.source), mode=a.mode & 0o7777
        )
        for a in assets
    }
    present = await file_states(provider, container_id, sorted(expected))
    if present == expected:
        logger.debug("%s 与容器内一致，跳过注入（gRPC）", label)
        return False, expected, present

    digest_mismatched = [
        a
        for a in assets
        if present.get(f"{base}/{a.name}") is None
        or present[f"{base}/{a.name}"].digest != expected[f"{base}/{a.name}"].digest
    ]
    mode_only_mismatched = [a for a in assets if a not in digest_mismatched]

    for asset in mode_only_mismatched:
        target = f"{base}/{asset.name}"
        if present[target].mode & expected[target].mode == expected[target].mode:
            continue
        chmod_result = await provider._exec_on(
            container_id,
            f"chmod {asset.mode & 0o7777:o} {target}",
            cwd="/",
            timeout=10.0,
        )
        if chmod_result.exit_code != 0:
            logger.warning(
                "%s 内容一致但 chmod 失败（gRPC，大概率是只读挂载），忽略: path=%s exit=%s",
                label,
                target,
                chmod_result.exit_code,
            )

    for asset in digest_mismatched:
        target = f"{base}/{asset.name}"
        async with _asset_upload_semaphore:
            data = await sandbox_support_to_thread(asset.source.read_bytes)
            await provider._client.file_write(container_id, target, data)
        chmod_result = await provider._exec_on(
            container_id,
            f"chmod {asset.mode & 0o7777:o} {target}",
            cwd="/",
            timeout=10.0,
        )
        if chmod_result.exit_code != 0:
            logger.warning(
                "%s chmod 失败（gRPC）: path=%s exit=%s",
                label,
                target,
                chmod_result.exit_code,
            )
    if digest_mismatched:
        logger.info(
            "已安装 %s 到沙盒（gRPC）: %s",
            label,
            ", ".join(str(a.source) for a in digest_mismatched),
        )
    return bool(digest_mismatched), expected, present
