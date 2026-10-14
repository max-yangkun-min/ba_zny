"""通过 SandboxServiceProvider 的 gRPC 原语往沙盒里装文件，跳过已经一致的部分。

跟 ``_docker_assets.put_assets_if_changed`` 同一个产品语义（同样的摘要比对算法，
直接复用 ``_docker_assets`` 里已经抽出来、跟 docker 无关的纯函数
``_probe_command``/``_parse_probe``/``host_asset_digest``），只是落盘手段换成
gRPC FileService 的逐文件 WriteFile + chmod——FileService 没有 put_archive 那种
批量 tar 接口（见 file.proto 的说明：这次只做"够 file-daemon 换血用"的最小集合），
所以没法直接复用 put_archive 那条路径。

两个调用方共用这一份：browserd 注入（``_grpc_browserd.py``）、沙盒内置 CLI 注入
（blade/langchain2cli/legacy_skill_mcp.py，见 docker.py::_install_sandbox_cli_assets
的 gRPC 对应实现）。
"""

from __future__ import annotations

import asyncio
import logging
from typing import TYPE_CHECKING, Sequence

from ._docker_assets import FileState, SandboxAsset, _parse_probe, _probe_command, host_asset_digest
from ._docker_threads import sandbox_support_to_thread

if TYPE_CHECKING:
    from .sandbox_service_provider import SandboxServiceProvider

logger = logging.getLogger(__name__)

# A cold-start burst must not retain one full platform binary per request.
# Each process uploads at most two asset payloads concurrently.
_asset_upload_semaphore = asyncio.Semaphore(2)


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
        f"{base}/{a.name}": FileState(digest=host_asset_digest(a.source), mode=a.mode & 0o7777)
        for a in assets
    }
    present = await file_states(provider, container_id, sorted(expected))
    if present == expected:
        logger.debug("%s 与容器内一致，跳过注入（gRPC）", label)
        return False, expected, present

    digest_mismatched = [
        a for a in assets
        if present.get(f"{base}/{a.name}") is None
        or present[f"{base}/{a.name}"].digest != expected[f"{base}/{a.name}"].digest
    ]
    mode_only_mismatched = [a for a in assets if a not in digest_mismatched]

    for asset in mode_only_mismatched:
        target = f"{base}/{asset.name}"
        # 0775 的只读 bind mount 已满足 0755 所需的可执行权限；无需再对
        # 只读挂载尝试 chmod（会返回 device or resource busy）。
        if present[target].mode & expected[target].mode == expected[target].mode:
            continue
        chmod_result = await provider._exec_on(
            container_id, f"chmod {asset.mode & 0o7777:o} {target}", cwd="/", timeout=10.0
        )
        if chmod_result.exit_code != 0:
            logger.warning(
                "%s 内容一致但 chmod 失败（gRPC，大概率是只读挂载），忽略: path=%s exit=%s",
                label, target, chmod_result.exit_code,
            )

    for asset in digest_mismatched:
        target = f"{base}/{asset.name}"
        async with _asset_upload_semaphore:
            data = await sandbox_support_to_thread(asset.source.read_bytes)
            await provider._client.file_write(container_id, target, data)
        chmod_result = await provider._exec_on(
            container_id, f"chmod {asset.mode & 0o7777:o} {target}", cwd="/", timeout=10.0
        )
        if chmod_result.exit_code != 0:
            logger.warning(
                "%s chmod 失败（gRPC）: path=%s exit=%s", label, target, chmod_result.exit_code
            )
    if digest_mismatched:
        logger.info(
            "已安装 %s 到沙盒（gRPC）: %s",
            label, ", ".join(str(a.source) for a in digest_mismatched),
        )
    return bool(digest_mismatched), expected, present
