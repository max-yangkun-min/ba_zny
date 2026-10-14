"""通过 SandboxServiceProvider 的 gRPC ExecService 实现 DepsInstallProvider。

docker 路径的对应实现是 `_docker_deps.py::DockerDepsMixin`——同一份产品语义
（pip install 一批 requirements/pyproject/inline 包，按 cache_key 记忆跳过重复
安装），落地手段换成 `execute_stream`（已经是 gRPC ExecService 的封装），不需要
`container.exec_run`/docker-py 特有的任何东西，这条比 browserd/CLI 资产注入
简单得多——没有二进制要注入，纯粹是"跑几条 shell 命令"。

真机复现过的故障：`SandboxServiceProvider` 完全没实现这个协议，
`sandbox.py` 的 `isinstance(provider, DepsInstallProvider)` 检查落空，任何
触发依赖安装的流程直接 `NotImplementedError`，不是降级，是硬崩溃。
"""

from __future__ import annotations

import logging
import uuid
from typing import TYPE_CHECKING

from .docker import SandboxError
from .docker_utils import shell_quote

if TYPE_CHECKING:
    from .sandbox_service_provider import SandboxServiceProvider

logger = logging.getLogger(__name__)

_CLEAN_INSTALL_ENV: dict[str, str] = {
    "HTTP_PROXY": "",
    "HTTPS_PROXY": "",
    "ALL_PROXY": "",
    "http_proxy": "",
    "https_proxy": "",
    "all_proxy": "",
}

#: 按 (container_id, sandbox_type, cache_key) 记忆——不带 image_digest 那一维
#: （docker 版有，这里没有）：EnsureRunningResponse 不带镜像摘要，多问一次会
#: 多一次 gRPC 往返，换来的只是"镜像升级但 container_id 没变"这一种边缘场景
#: 的缓存失效，而 container_id 本身在容器被 Upgrade/Restart 时就会变，
#: 已经覆盖了"内容变了要重装"的主要场景。
_deps_installed: set[tuple[str, str, str]] = set()


class GrpcDepsController:
    def __init__(self, provider: SandboxServiceProvider) -> None:
        self._provider = provider

    async def install_requirements(
        self,
        *,
        cache_key: str,
        sandbox_type: str = "default",
        requirements_path: str | None = None,
        pyproject_path: str | None = None,
        inline_packages: list[str] | None = None,
    ) -> None:
        container_id = await self._provider._ensure_container(sandbox_type)
        memo_key = (container_id, sandbox_type, cache_key)
        if memo_key in _deps_installed:
            logger.debug(
                "跳过依赖安装（gRPC，已缓存）: cache_key=%s sandbox_type=%s",
                cache_key, sandbox_type,
            )
            return

        if requirements_path:
            await self._pip_install(container_id, sandbox_type, "-r", requirements_path)

        if pyproject_path:
            project_dir = pyproject_path.rsplit("/", 1)[0] if "/" in pyproject_path else "."
            tmp_dir = f"/tmp/_blade_deps_{uuid.uuid4().hex[:8]}"
            copy_cmd = f"cp -r {shell_quote(project_dir)} {tmp_dir}"
            await self._exec(container_id, sandbox_type, copy_cmd)
            await self._pip_install(container_id, sandbox_type, tmp_dir)

        if inline_packages:
            for pkg in inline_packages:
                await self._pip_install(container_id, sandbox_type, pkg)

        _deps_installed.add(memo_key)
        logger.info(
            "依赖安装完成（gRPC）: cache_key=%s sandbox_type=%s container=%s",
            cache_key, sandbox_type, container_id,
        )

    async def _pip_install(self, container_id: str, sandbox_type: str, *args: str) -> None:
        quoted_args = " ".join(shell_quote(a) for a in args)
        cmd = f"pip install --no-cache-dir {quoted_args}"

        exit_code: int | None = None
        output_parts: list[str] = []
        async for chunk in self._provider.execute_stream(
            cmd, cwd="/root", timeout=300, env=_CLEAN_INSTALL_ENV, sandbox_type=sandbox_type
        ):
            if chunk.kind in ("stdout", "stderr") and chunk.data:
                output_parts.append(chunk.data)
            elif chunk.kind == "end":
                exit_code = chunk.exit_code

        if exit_code != 0:
            output = "".join(output_parts).strip()
            raise SandboxError(
                f"pip install {quoted_args} 失败 (exit {exit_code}): {output[-500:]}"
            )

    async def _exec(self, container_id: str, sandbox_type: str, command: str) -> None:
        exit_code: int | None = None
        async for chunk in self._provider.execute_stream(command, cwd="/root", timeout=60, sandbox_type=sandbox_type):
            if chunk.kind == "end":
                exit_code = chunk.exit_code
        if exit_code != 0:
            raise SandboxError(f"容器命令失败 (exit {exit_code}): {command}")
