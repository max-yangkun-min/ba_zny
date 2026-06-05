"""Docker sandbox dependency installation mixin."""

from __future__ import annotations

import logging
import uuid

from ._docker_persistent import _persistent_deps_installed
from .docker_utils import shell_quote

logger = logging.getLogger(__name__)


class DockerDepsMixin:
    CONTAINER_SESSION_DIR: str
    _CLEAN_INSTALL_ENV: dict[str, str] = {
        "HTTP_PROXY": "",
        "HTTPS_PROXY": "",
        "ALL_PROXY": "",
        "http_proxy": "",
        "https_proxy": "",
        "all_proxy": "",
    }

    async def install_requirements(
        self,
        *,
        cache_key: str,
        sandbox_type: str = "default",
        requirements_path: str | None = None,
        pyproject_path: str | None = None,
        inline_packages: list[str] | None = None,
    ) -> None:
        """在容器中安装 Python 依赖（DepsInstallProvider 实现）。"""
        container = await self._ensure_container(sandbox_type)
        container_id: str = container.id or container.short_id or ""
        image_digest = self._image_digests.get(sandbox_type, "")

        memo_key = (container_id, image_digest, sandbox_type, cache_key)
        deps_installed = _persistent_deps_installed if self._is_persistent else self._deps_installed
        if memo_key in deps_installed:
            logger.debug(
                "跳过依赖安装 (已缓存): cache_key=%s, sandbox_type=%s",
                cache_key, sandbox_type,
            )
            return

        if requirements_path:
            await self._pip_install(
                container, "-r", requirements_path,
            )

        if pyproject_path:
            project_dir = pyproject_path.rsplit("/", 1)[0] if "/" in pyproject_path else "."
            tmp_dir = f"/tmp/_blade_deps_{uuid.uuid4().hex[:8]}"
            copy_cmd = f"cp -r {shell_quote(project_dir)} {tmp_dir}"
            await self._exec_in_container(container, copy_cmd)
            await self._pip_install(container, tmp_dir)

        if inline_packages:
            for pkg in inline_packages:
                await self._pip_install(container, pkg)

        deps_installed.add(memo_key)
        logger.info(
            "依赖安装完成: cache_key=%s, sandbox_type=%s, container=%s",
            cache_key, sandbox_type, container.short_id,
        )

    async def _pip_install(
        self,
        container,
        *args: str,
    ) -> None:
        quoted_args = " ".join(shell_quote(a) for a in args)
        cmd = f"pip install --no-cache-dir {quoted_args}"

        exit_code: int | None = None
        output_parts: list[str] = []

        async for chunk in self._exec_stream_internal(
            container, cmd,
            workdir=self.CONTAINER_SESSION_DIR,
            timeout=300,
            env=self._CLEAN_INSTALL_ENV,
        ):
            if chunk.kind in ("stdout", "stderr"):
                output_parts.append(chunk.data)
            elif chunk.kind == "end":
                exit_code = chunk.exit_code

        if exit_code != 0:
            output = "".join(output_parts).strip()
            raise self._sandbox_error(
                f"pip install {quoted_args} 失败 (exit {exit_code}): {output[-500:]}"
            )

    async def _exec_in_container(
        self,
        container,
        command: str,
    ) -> None:
        async for chunk in self._exec_stream_internal(
            container, command,
            workdir=self.CONTAINER_SESSION_DIR,
            timeout=60,
        ):
            if chunk.kind == "end" and chunk.exit_code != 0:
                raise self._sandbox_error(
                    f"容器命令失败 (exit {chunk.exit_code}): {command}"
                )
