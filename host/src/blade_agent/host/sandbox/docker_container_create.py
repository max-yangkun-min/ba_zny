"""Docker sandbox container creation helpers."""

from __future__ import annotations

import asyncio
import logging
import os
import time
from collections.abc import Sequence
from pathlib import Path
from typing import TYPE_CHECKING, Any

from ._docker_threads import docker_to_thread
from ..container_paths import WORKSPACE_PARENT_PATH
from ..db import get_host_id
from ._docker_agent_home import GLOBAL_SKILLS_DIR, install_agent_home
from ._docker_stats import docker_operation_source
from ._docker_persistent import (
    LABEL_PERSISTENT,
    LABEL_USER_ID,
    _build_user_home_volume_name,
    resolve_newest_local_sandbox_image,
)
from .container_spec import RUNNER_DAEMON_PORT, runner_daemon_publish_host
from ._docker_browserd import BROWSERD_PORT
from ._docker_mobiled import MOBILED_CONTROL_PORT
from ._docker_helpers import detect_dri_render_node
from .container_spec import build_sandbox_container_spec
from .docker_bg import (
    BACKGROUND_MOUNT_PATH,
    BG_WRAPPER_CONTAINER_PATH,
    SUPERVISOR_CONTAINER_PATH,
)
from .docker_runtime import resolve_host_bind_path, resolve_host_path

if TYPE_CHECKING:
    import docker.models.containers

logger = logging.getLogger(__name__)
_to_thread = docker_to_thread


class DockerContainerCreateMixin:
    """Create Docker containers for sandbox sessions."""

    async def _create_container(
        self,
        sandbox_type: str,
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
            newest_local_image = await _to_thread(
                resolve_newest_local_sandbox_image, client, self._image
            )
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
            if self._builtin_skills_source_root is None:
                raise SandboxCreateError("仓库 builtin/skills 目录不存在")
            builtin_skills_source = resolve_host_bind_path(
                self._builtin_skills_source_root,
                client,
                "builtin_skills",
            )
            workspace_str = str(
                resolve_host_path(
                    workspace_resolved,
                    current_mounts,
                    running_in_container=running_in_container,
                    label="workspace",
                )
            )
        except ValueError as exc:
            raise SandboxCreateError(str(exc)) from exc
        volumes: dict[str, dict[str, str]] = {
            str(
                self._supervisor_mount_source(
                    current_mounts=current_mounts,
                    running_in_container=running_in_container,
                )
            ): {"bind": SUPERVISOR_CONTAINER_PATH, "mode": "ro"},
            str(
                self._bg_wrapper_mount_source(
                    current_mounts=current_mounts,
                    running_in_container=running_in_container,
                )
            ): {"bind": BG_WRAPPER_CONTAINER_PATH, "mode": "ro"},
            str(builtin_skills_source): {"bind": GLOBAL_SKILLS_DIR, "mode": "ro"},
        }
        if self._user_home_host_path is None:
            volumes[str(self._daemon_run_root)] = {
                "bind": DAEMON_MOUNT_PATH,
                "mode": "rw",
            }
        if self._needs_background_bind_mount():
            volumes[
                str(
                    self._bg_logs_mount_source(
                        current_mounts=current_mounts,
                        running_in_container=running_in_container,
                    )
                )
            ] = {"bind": BACKGROUND_MOUNT_PATH, "mode": "rw"}
        if self._user_home_host_path is None:
            volumes[str(Path(workspace_str).parent)] = {
                "bind": str(Path(self.CONTAINER_SESSION_DIR).parent),
                "mode": "rw",
            }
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
            workspace_path=WORKSPACE_PARENT_PATH,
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
                "blade.host_id": get_host_id(),
                "blade.session_id": "" if self._is_persistent else self._session_id,
                LABEL_LAST_ACTIVE: str(time.time()),
                LABEL_PERSISTENT: "true" if self._is_persistent else "false",
                LABEL_USER_ID: self._user_id or "",
            },
            "command": "sleep infinity",
            # 容器 PID 1 是裸的 sleep，没有 init/reaper：browserd 用 SIGKILL 回收整个
            # Chrome 进程组时，renderer/GPU 等子进程与其父进程（Chrome 主进程）同时
            # 死亡，来不及被父进程 wait() 收殓，就被过继给 PID 1——sleep 不调用
            # waitpid()，孤儿永久变僵尸、越攒越多。init=True 让 Docker 注入极小的
            # tini 当 PID 1，自动收殓所有孤儿，零镜像改动（Docker ≥1.13 原生支持）。
            "init": True,
            "network_mode": "bridge",
            "extra_hosts": spec.extra_hosts,
            "mem_limit": mem_limit,
            # 只给 mem_limit 时 Docker 默认 memswap = 2×mem：沙盒吃满内存不会被 cgroup
            # 干净地 OOM kill 掉，而是转去吃宿主 swap，整机 swap 抖动会把后端和其他用户
            # 的沙盒一起拖垮。设成与 mem_limit 相等即禁用 swap，超限只杀沙盒内的进程。
            "memswap_limit": mem_limit,
            "cpu_shares": cpu_shares,
            "pids_limit": self._config.pids_limit,
        }
        docker_info = await self._read_docker_info(client)
        run_kwargs.update(await _to_thread(self._fresh_io_create_options, client))
        nano_cpus = self._cpu_nano_limit(docker_info)
        if nano_cpus is not None:
            run_kwargs["nano_cpus"] = nano_cpus
        if sandbox_type == "default" and self._config.browser_seccomp:
            run_kwargs["security_opt"] = [f"seccomp={self._config.browser_seccomp}"]
        if self._storage_quota_supported(docker_info):
            run_kwargs["storage_opt"] = {"size": storage_size}
        if port_bindings:
            run_kwargs["ports"] = {
                f"{container_port}/tcp": host_port
                for host_port, container_port in port_bindings
            }
        if sandbox_type == "default":
            if f"{BROWSERD_PORT}/tcp" in run_kwargs.get("ports", {}):
                raise SandboxCreateError(
                    f"port_bindings 里声明的容器内端口 {BROWSERD_PORT} 跟 browserd 固定占用的"
                    f"端口冲突，请换一个容器内端口"
                )
            publish_host = os.environ.get("BLADE_BROWSERD_PUBLISH_HOST", "127.0.0.1")
            run_kwargs.setdefault("ports", {})[f"{BROWSERD_PORT}/tcp"] = (
                publish_host,
                None,
            )
            if f"{MOBILED_CONTROL_PORT}/tcp" in run_kwargs.get("ports", {}):
                raise SandboxCreateError(
                    f"port_bindings 里声明的容器内端口 {MOBILED_CONTROL_PORT} 跟手机隧道服务固定占用的"
                    f"端口冲突，请换一个容器内端口"
                )
            # 手机隧道服务的控制面/信令端口，与 browserd 同形：宿主回环 + 随机端口，
            # 由后端按容器推导，不映射到公网。
            run_kwargs.setdefault("ports", {})[f"{MOBILED_CONTROL_PORT}/tcp"] = (
                publish_host,
                None,
            )
        if sandbox_type == "default":
            if f"{RUNNER_DAEMON_PORT}/tcp" in run_kwargs.get("ports", {}):
                raise SandboxCreateError(
                    f"port_bindings 的容器内端口 {RUNNER_DAEMON_PORT} 与沙盒执行通道冲突"
                )
            try:
                execution_host = runner_daemon_publish_host()
            except ValueError as exc:
                raise SandboxCreateError(str(exc)) from exc
            run_kwargs.setdefault("ports", {})[f"{RUNNER_DAEMON_PORT}/tcp"] = (execution_host, None)
        if sandbox_type == "default":
            render_node = detect_dri_render_node()
            if render_node:
                run_kwargs.setdefault("devices", []).append(
                    f"{render_node}:{render_node}:rwm"
                )
        try:
            with docker_operation_source("containers.run", "sandbox_create"):
                container = await _to_thread(
                    self._run_container_with_io_fallback,
                    client,
                    run_kwargs,
                )
        except docker.errors.APIError as exc:
            if "No such image" in str(exc) or isinstance(
                exc, docker.errors.ImageNotFound
            ):
                raise SandboxCreateError(
                    f"沙盒镜像 '{image}' 不存在，请先构建: docker build -t {image} <dockerfile-path>"
                )
            # storage_opt/devices 都是"探测到能力就带上、Docker 实际不接受也不该
            # 阻断沙盒创建"的可选增强（配额限制、GPU 直通）——两者由完全独立的
            # 宿主机特征决定（文件系统类型 vs. 设备命名空间可见性），同一次部署
            # 里两个都被拒绝并不矛盾（Codex review 指出：如果只做一次性重试，
            # 第一次重试去掉了 storage_opt 之后如果又暴露出 devices 那个本来也
            # 会被拒绝的问题，第二次失败就直接报错了，即使去掉两者本可以成功）。
            # 循环剥离，每次剥一个当前异常信息匹配的可选项再重试，直到成功、或
            # 没有更多可剥离的可选项为止（最多 2 轮，run_kwargs 里只有这两个
            # 候选，不会无限循环）。
            last_exc = exc
            while True:
                if "storage_opt" in run_kwargs and "storage-opt" in str(last_exc).lower():
                    logger.warning(
                        "storage_opt 被 Docker 拒绝（XFS 可能未开启 pquota），不带配额重试: %s",
                        last_exc,
                    )
                    run_kwargs.pop("storage_opt")
                elif "devices" in run_kwargs and "device" in str(last_exc).lower():
                    logger.warning(
                        "GPU render node 直通被 Docker 拒绝，退回纯软渲染重试: %s",
                        last_exc,
                    )
                    run_kwargs.pop("devices")
                else:
                    raise SandboxCreateError(
                        f"创建容器失败 (image={image}): {last_exc}"
                    ) from last_exc
                try:
                    with docker_operation_source(
                        "containers.run", "sandbox_create_retry"
                    ):
                        container = await _to_thread(
                            self._run_container_with_io_fallback,
                            client,
                            run_kwargs,
                        )
                    break
                except docker.errors.ImageNotFound:
                    raise SandboxCreateError(
                        f"沙盒镜像 '{image}' 不存在，请先构建: docker build -t {image} <dockerfile-path>"
                    )
                except docker.errors.APIError as retry_exc:
                    last_exc = retry_exc
        except docker.errors.ImageNotFound:
            raise SandboxCreateError(
                f"沙盒镜像 '{image}' 不存在，请先构建: docker build -t {image} <dockerfile-path>"
            )

        if self._is_persistent:
            try:
                await asyncio.wait_for(_to_thread(container.reload), timeout=10)
            except (asyncio.TimeoutError, Exception) as exc:
                logger.warning(
                    "容器 %s 创建后 reload 失败，移除避免幽灵容器: %s",
                    container.short_id,
                    exc,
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
            await _to_thread(self._cache_image_digest, sandbox_type, container)
        await self._ensure_io_limits(container)
        await self._install_sandbox_cli_assets(container)
        await install_agent_home(
            container,
            user_id=self._user_id,
            user_name=self._git_user_name,
        )
        await self._ensure_daemon_started(container)
        await self._ensure_browserd(container, sandbox_type)

        logger.info(
            "容器已创建: id=%s, session=%s, type=%s, image=%s",
            container.short_id,
            self._session_id,
            sandbox_type,
            image,
        )
        return container
