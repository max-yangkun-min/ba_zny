"""Docker sandbox container creation helpers."""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Sequence
from pathlib import Path
from typing import TYPE_CHECKING, Any

from ._docker_agent_home import install_agent_home
from ._docker_stats import docker_operation_source
from ._docker_persistent import (
    LABEL_PERSISTENT,
    LABEL_USER_ID,
    _build_user_home_volume_name,
    resolve_newest_local_sandbox_image,
)
from .container_spec import build_sandbox_container_spec
from .docker_bg import BACKGROUND_MOUNT_PATH, SUPERVISOR_CONTAINER_PATH
from .docker_runtime import resolve_host_bind_path

if TYPE_CHECKING:
    import docker.models.containers

logger = logging.getLogger(__name__)
_to_thread = asyncio.to_thread


class DockerContainerCreateMixin:
    """Create Docker containers for sandbox sessions."""

    async def _create_container(
        self, sandbox_type: str,
        *,
        port_bindings: Sequence[tuple[int, int]] = (),
    ) -> docker.models.containers.Container:
        """创建一个新的 Docker 容器。"""
        import docker.errors

        from . import docker as docker_module
        from .docker import (
            DAEMON_MOUNT_PATH,
            LABEL_LAST_ACTIVE,
            LABEL_TYPE,
            SandboxCreateError,
        )

        client = self._get_client()
        image = self._image
        if self._is_persistent:
            newest_local_image = resolve_newest_local_sandbox_image(client, self._image)
            if newest_local_image is not None:
                image = newest_local_image[0]

        container_id = docker_module.current_container_id()
        if container_id is None:
            current_mounts = ()
        else:
            try:
                current_mounts = docker_module.load_current_container_mounts(client)
            except Exception as exc:
                raise SandboxCreateError(
                    f"无法读取当前容器挂载信息，拒绝继续创建 sandbox: {exc}"
                ) from exc
        running_in_container = container_id is not None
        try:
            workspace_resolved = docker_module.safe_resolve_dir(self._root, "workspace")
            agent_home_prepared = False
            # 优先使用 BLADE_AGENT_HOST_DIR 显式映射
            host_remapped = self._remap_to_host(workspace_resolved)
            if host_remapped is not None:
                workspace_str = str(host_remapped)
            else:
                workspace_source = docker_module.resolve_mount_source(workspace_resolved, current_mounts)
                if running_in_container and workspace_source is None:
                    raise SandboxCreateError(
                        f"workspace 路径未出现在当前容器挂载中，拒绝继续创建 sandbox: {workspace_resolved}"
                    )
                workspace_str = str(workspace_source or workspace_resolved)
        except ValueError as exc:
            raise SandboxCreateError(str(exc)) from exc
        volumes: dict[str, dict[str, str]] = {
            str(self._supervisor_mount_source(
                current_mounts=current_mounts,
                running_in_container=running_in_container,
            )): {"bind": SUPERVISOR_CONTAINER_PATH, "mode": "ro"},
            str(self._bg_logs_mount_source(
                current_mounts=current_mounts,
                running_in_container=running_in_container,
            )): {"bind": BACKGROUND_MOUNT_PATH, "mode": "rw"},
            str(self._daemon_run_root): {"bind": DAEMON_MOUNT_PATH, "mode": "rw"},
        }
        if self._user_home_host_path is None:
            # Fallback deployments keep the user workspace tree on the host
            # while HOME itself remains a named volume. Mount the whole tree so
            # every session can use its own child cwd in the shared container.
            volumes[str(Path(workspace_str).parent)] = {
                "bind": str(Path(self.CONTAINER_SESSION_DIR).parent),
                "mode": "rw",
            }
        if self._skills_root is not None:
            try:
                skills_resolved = docker_module.safe_resolve_dir(self._skills_root, "skills_root")
                skills_host = self._remap_to_host(skills_resolved)
                if skills_host is not None:
                    skills_str = str(skills_host)
                else:
                    skills_source = docker_module.resolve_mount_source(skills_resolved, current_mounts)
                    if running_in_container and skills_source is None:
                        raise SandboxCreateError(
                            "skills_root 路径未出现在当前容器挂载中，拒绝继续创建 sandbox: "
                            f"{skills_resolved}"
                        )
                    skills_str = str(skills_source or skills_resolved)
            except ValueError as exc:
                raise SandboxCreateError(str(exc)) from exc
            volumes[skills_str] = {"bind": docker_module.SKILLS_MOUNT_PATH, "mode": "ro"}
        if self._user_home_host_path is not None:
            try:
                user_home_source = resolve_host_bind_path(
                    self._user_home_host_path,
                    client,
                    "user_home_host_path",
                )
            except ValueError as exc:
                raise SandboxCreateError(str(exc)) from exc
            volumes[str(user_home_source)] = {
                "bind": docker_module.CONTAINER_HOME,
                "mode": "rw",
            }
        elif self._is_persistent:
            assert self._user_id is not None
            volumes[_build_user_home_volume_name(self._user_id)] = {
                "bind": docker_module.CONTAINER_HOME,
                "mode": "rw",
            }
        else:
            volumes[str(Path(workspace_str) / ".root")] = {
                "bind": docker_module.CONTAINER_HOME,
                "mode": "rw",
            }

        spec = build_sandbox_container_spec(
            self._config,
            workspace_path=self.CONTAINER_SESSION_DIR,
        )
        env = spec.environment
        mem_limit, cpu_shares, storage_size = self._resource_limits()
        run_kwargs: dict[str, Any] = {
            "image": image,
            "detach": True,
            "name": self._build_container_name(sandbox_type),
            "user": spec.user,
            "volumes": volumes,
            "working_dir": spec.working_dir,
            "environment": env,
            "labels": {
                LABEL_TYPE: sandbox_type,
                LABEL_LAST_ACTIVE: str(time.time()),
                LABEL_PERSISTENT: "true",
                LABEL_USER_ID: self._user_id or "",
            },
            "command": "sleep infinity",
            "network_mode": "bridge",
            "extra_hosts": spec.extra_hosts,
            "mem_limit": mem_limit,
            "cpu_shares": cpu_shares,
            "pids_limit": self._config.pids_limit,
        }
        if self._storage_quota_supported(client):
            run_kwargs["storage_opt"] = {"size": storage_size}
        if port_bindings:
            run_kwargs["ports"] = {
                f"{container_port}/tcp": host_port
                for host_port, container_port in port_bindings
            }
        try:
            with docker_operation_source("containers.run", "sandbox_create"):
                container = await _to_thread(
                    client.containers.run,
                    **run_kwargs,
                )
        except docker.errors.APIError as exc:
            if "storage_opt" in run_kwargs and "storage-opt" in str(exc).lower():
                logger.warning(
                    "storage_opt 被 Docker 拒绝（XFS 可能未开启 pquota），不带配额重试: %s",
                    exc,
                )
                run_kwargs.pop("storage_opt")
                try:
                    with docker_operation_source("containers.run", "sandbox_create_retry"):
                        container = await _to_thread(
                            client.containers.run,
                            **run_kwargs,
                        )
                except docker.errors.ImageNotFound:
                    raise SandboxCreateError(
                        f"沙盒镜像 '{image}' 不存在，请先构建: docker build -t {image} <dockerfile-path>"
                    )
                except docker.errors.APIError as retry_exc:
                    raise SandboxCreateError(
                        f"创建容器失败 (image={image}): {retry_exc}"
                    ) from retry_exc
            elif "No such image" in str(exc) or isinstance(exc, docker.errors.ImageNotFound):
                raise SandboxCreateError(
                    f"沙盒镜像 '{image}' 不存在，请先构建: docker build -t {image} <dockerfile-path>"
                )
            else:
                raise SandboxCreateError(
                    f"创建容器失败 (image={image}): {exc}"
                ) from exc
        except docker.errors.ImageNotFound:
            raise SandboxCreateError(
                f"沙盒镜像 '{image}' 不存在，请先构建: docker build -t {image} <dockerfile-path>"
            )

        if self._is_persistent:
            # 持久容器会跨 session/版本复用，需要刷新状态和镜像 digest。
            try:
                await asyncio.wait_for(_to_thread(container.reload), timeout=10)
            except (asyncio.TimeoutError, Exception) as exc:
                logger.warning(
                    "容器 %s 创建后 reload 失败，移除避免幽灵容器: %s",
                    container.short_id, exc,
                )
                try:
                    await _to_thread(container.remove, force=True)
                except Exception:
                    logger.warning(
                        "移除幽灵容器 %s 失败，依赖 reap_orphans 兜底",
                        container.short_id,
                    )
                raise SandboxCreateError(
                    f"容器创建后状态刷新失败 (image={image}): {exc}"
                ) from exc
            self._cache_image_digest(sandbox_type, container)
        await self._install_blade_cli_binary(container)
        await install_agent_home(container, content_prepared=agent_home_prepared)
        await self._ensure_daemon_started(container)

        logger.info(
            "容器已创建: id=%s, session=%s, type=%s, image=%s",
            container.short_id, self._session_id, sandbox_type, image,
        )
        return container
