"""往 gRPC 沙盒（SandboxServiceProvider）里装 blade CLI / langchain2cli / legacy
skill MCP adapter。docker 路径的对应实现是 ``docker.py::_install_sandbox_cli_assets``，
同一份产品语义换成 gRPC 落盘手段（见 ``_grpc_assets.py`` 的说明：逐文件 WriteFile
+ chmod，FileService 没有 put_archive 那种批量 tar 接口）。

真机复现过的故障：``SandboxServiceProvider`` 建出来的容器里压根没有这三个文件，
`blade` 命令在容器内直接是 "executable file not found in $PATH"——docker 路径
一直靠 `_install_sandbox_cli_assets` 无条件注入，gRPC 路径接入以来一直没人补
这一块。
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import TYPE_CHECKING

from ._docker_assets import SandboxAsset
from ._docker_provider_utils import resolve_blade_cli_binary
from ._grpc_assets import put_assets_if_changed
from ._runtime_assets import binary_for_architecture
from ._docker_threads import sandbox_support_to_thread
from ._retired_cli_assets import retire_grpc_cli_assets
from ..skills import legacy_mcp_adapter

if TYPE_CHECKING:
    from .sandbox_service_provider import SandboxServiceProvider

logger = logging.getLogger(__name__)

_CLI_DEST = "/usr/local"


def _resolve_langchain2cli() -> Path | None:
    for parent in Path(__file__).resolve().parents:
        candidate = parent / "builtin" / "clis" / "langchain2cli" / "langchain2cli.py"
        if candidate.is_file():
            return candidate
    return None


async def ensure_sandbox_cli_assets(provider: SandboxServiceProvider, container_id: str) -> None:
    """blade CLI 缺失时直接抛错，不降级——docker 版 `_install_sandbox_cli_assets`
    对同样的缺失也是抛 SandboxCreateError，不是"增值能力，失败就算了"那一类
    （browserd/chrome 才是；沙盒里没有 blade CLI 意味着很多工具直接不能用，不是
    体验降级）。
    """
    mount_check = await provider._exec_on(
        container_id,
        "grep -Fq ' /usr/local/bin/blade ' /proc/self/mountinfo && test -x /usr/local/bin/blade",
        cwd="/",
        timeout=10.0,
    )
    blade_mounted = mount_check.exit_code == 0
    blade_source = None if blade_mounted else resolve_blade_cli_binary()
    if not blade_mounted and blade_source is None:
        raise RuntimeError(
            "blade CLI 二进制不存在：请先执行 "
            "make -C builtin/clis/blade-cli build-all 构建 dist/blade"
        )
    if blade_source is not None:
        blade_source = await sandbox_support_to_thread(binary_for_architecture, blade_source, getattr(provider, "_runtime_architecture", "") or "")
    langchain2cli = _resolve_langchain2cli()
    if langchain2cli is None:
        raise RuntimeError("内置 CLI 资产不存在: builtin/clis/langchain2cli/langchain2cli.py")
    legacy_mcp_source = Path(legacy_mcp_adapter.__file__)

    assets = (
        *((SandboxAsset("bin/blade", blade_source, 0o755),) if blade_source else ()),
        SandboxAsset("bin/langchain2cli", langchain2cli, 0o555),
        SandboxAsset("lib/blade/legacy_skill_mcp.py", legacy_mcp_source, 0o555),
    )
    await put_assets_if_changed(
        provider, container_id, assets=assets, dest=_CLI_DEST, label="沙盒内置 CLI（gRPC）"
    )
    await retire_grpc_cli_assets(provider, container_id)
