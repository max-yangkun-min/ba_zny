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
from ._docker_appmirrord import APPMIRRORD_PORT
from ._docker_browserd import BROWSERD_PORT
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
# Docker 调用一律走专用线程池，不占默认 executor（聊天热路径也在那上面）。
# 名字保留为 _to_thread：测试按这个名字 monkeypatch。见 _docker_threads。
_to_thread = docker_to_thread


def _path_overlaps(a: str, b: str) -> bool:
    """判断两个挂载源路径是不是同一棵目录树上的祖先/后代关系（含相等）。

    只用来判 extra_app_mount 的宿主路径跟既有**可写**挂载有没有目录树重叠——
    不能只查字符串相等：extra_app_mount 的源如果是某个既有可写挂载（比如
    user_home，根路径 /srv/users/alice）下面的子目录（比如
    /srv/users/alice/licensed-app），字符串完全不同，会被现有的相等判断
    放过，容器建出来后这条路径会以只读身份挂到 /opt/apps/... 下，但沙盒
    代码照样能通过前面那个可写的 user_home 挂载点找到同一份宿主文件改掉
    ——对外宣称的只读边界名存实亡（Codex review 指出）。两个方向都要查
    （extra 是既有挂载的子目录，或者既有挂载是 extra 的子目录），只要
    目录树上有重叠就是同一类风险，不分谁包含谁。

    a/b 不是同一种路径形态（比如其中一个其实是 Docker 具名 volume 而不是
    真实文件系统路径）时，Path.relative_to 会直接返回不匹配，天然安全
    地跳过——不需要额外分支去区分。
    """
    if a == b:
        return True
    pa, pb = Path(a), Path(b)
    try:
        pb.relative_to(pa)
        return True
    except ValueError:
        pass
    try:
        pa.relative_to(pb)
        return True
    except ValueError:
        pass
    return False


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
            # Fallback deployments keep the user workspace tree on the host
            # while HOME itself remains a named volume. Mount the whole tree so
            # every session can use its own child cwd in the shared container.
            volumes[str(Path(workspace_str).parent)] = {
                "bind": str(Path(self.CONTAINER_SESSION_DIR).parent),
                "mode": "rw",
            }
        if self._skills_root is not None:
            try:
                skills_resolved = docker_module.safe_resolve_dir(
                    self._skills_root, "skills_root"
                )
                skills_str = str(
                    resolve_host_path(
                        skills_resolved,
                        current_mounts,
                        running_in_container=running_in_container,
                        label="skills_root",
                    )
                )
            except ValueError as exc:
                raise SandboxCreateError(str(exc)) from exc
            volumes[skills_str] = {
                "bind": docker_module.SKILLS_MOUNT_PATH,
                "mode": "ro",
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

        for host_path, container_path in self._extra_app_mounts:
            # 通用应用挂载：调用方显式传入 (host_path, container_path)，这里只做路径
            # 存在性校验 + 只读挂载，不判断"谁能挂什么"（需求 3.4，见 design-wp2-wp3.md）。
            # 特意放在其它所有挂载注册完之后（workspace/skills_root/supervisor/
            # user_home 等）：下面的冲突检测要看到完整的 volumes 才可靠——早前
            # 这段循环放在 user_home_host_path 那个 if/elif/else 之前，能查到
            # workspace/skills_root 的冲突，却查不到 user_home 的冲突（那时候
            # 还没注册），真实复现过：extra_app_mount 的宿主路径如果跟
            # user_home_host_path 撞了，后面那行 volumes[user_home_source] = ...
            # 照样会把这条 extra_app_mount 记录静默覆盖掉，容器建出来缺了配置的
            # 应用目录。
            try:
                extra_resolved = docker_module.safe_resolve_dir(
                    Path(host_path), f"extra_app_mount:{container_path}"
                )
            except ValueError as exc:
                raise SandboxCreateError(str(exc)) from exc
            extra_key = str(extra_resolved)
            # volumes 按宿主源路径为键——如果这条 extra_app_mount 配置的宿主路径
            # 跟既有挂载（workspace/skills_root/user_home 等）的宿主源路径撞了
            # （配置失误：比如误把 BLADE_APPMIRRORD_EXTRA_APP_MOUNT 指向了这些
            # 目录之一），直接赋值会静默覆盖前面那条记录，容器建出来后那个更基础
            # 的挂载反而没挂上、那个路径被错误地绑到了应用目标位置——这种配置
            # 错误应该在建容器阶段就报错拒绝，不能悄悄用一个坏的挂载布局把容器
            # 建出来。源、目的地两个方向都要查：目的地冲突（两个不同宿主路径配
            # 成绑到同一个容器内路径）虽然不会触发 dict 覆盖，但同样是配置错误，
            # 同样应该在这里就拒绝，不要留给 Docker daemon 在实际挂载时给出一个
            # 更难懂的报错。
            if extra_key in volumes:
                raise SandboxCreateError(
                    f"extra_app_mount 的宿主路径与既有挂载冲突，拒绝创建 sandbox: "
                    f"{extra_key} 已经绑定到 {volumes[extra_key]['bind']}，"
                    f"不能再绑到 {container_path}"
                )
            # 只读边界能不能守住，取决于这条路径底下的文件是不是也能通过别的
            # 可写挂载点摸到——只查字符串相等挡不住子目录/父目录重叠这种更
            # 隐蔽的情况，见 _path_overlaps 头注释。只跟 mode=="rw" 的既有
            # 挂载比：两个只读挂载即使目录树重叠，暴露的仍然只是只读视图，
            # 不构成这条边界要防的风险。
            writable_overlap = next(
                (
                    src
                    for src, spec in volumes.items()
                    if spec["mode"] == "rw" and _path_overlaps(extra_key, src)
                ),
                None,
            )
            if writable_overlap is not None:
                raise SandboxCreateError(
                    f"extra_app_mount 的宿主路径跟既有可写挂载 {writable_overlap} 在目录树上"
                    f"重叠，拒绝创建 sandbox：{extra_key} 底下的文件能通过那个可写挂载点"
                    f"改动，只读挂载到 {container_path} 起不到隔离作用"
                )
            # 容器内目的地也要查目录树重叠，不只是完全相同——挂到既有挂载
            # 的子目录（比如 /root/.ssh，/root 已经整个绑成了可写的
            # CONTAINER_HOME）会在容器里产生一层嵌套 bind mount，把 /root
            # 下这部分路径悄悄换成这条 extra_app_mount 的只读内容，用户在
            # 那个位置原本应该看到的东西（不管是他自己的可写数据，还是别的
            # 只读挂载暴露的内容）被直接遮住，这不只是"多暴露了一个应用"，
            # 是悄悄改写/隐藏了用户已有的数据（Codex review 指出）。反过来
            # （extra_app_mount 的目的地是既有挂载目的地的祖先目录）同样会
            # 让既有挂载被这条新挂载盖住，取决于 Docker 挂载生效的顺序，是
            # 同一类不可预期的问题。不区分既有挂载是 ro 还是 rw——遮住只读
            # 内容同样是"用户预期能看到的东西不见了"，跟遮住可写内容一样
            # 都是数据可见性被破坏，不是只读边界被绕过那类安全问题，不需要
            # 像宿主路径那边一样只挑 rw 的比。
            dest_overlap = next(
                (
                    src
                    for src, spec in volumes.items()
                    if _path_overlaps(container_path, spec["bind"])
                ),
                None,
            )
            if dest_overlap is not None:
                raise SandboxCreateError(
                    f"extra_app_mount 的容器内路径与既有挂载在目录树上重叠，拒绝创建 sandbox: "
                    f"{container_path} 跟 {dest_overlap}（绑到 {volumes[dest_overlap]['bind']}）"
                    f"存在祖先/后代关系，会互相遮盖对方的内容"
                )
            volumes[extra_key] = {"bind": container_path, "mode": "ro"}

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
        # 放宽 seccomp：沙盒内 headless Chrome/node 才能创建线程
        # （详见 SandboxConfig.browser_seccomp 注释）。只对 default 沙盒放宽——
        # browserd/Chrome 只在 default 沙盒里跑（见 _ensure_browserd），非 default
        # （skill 专用容器）不需要这层放宽，不该无谓扩大它们的 syscall 过滤面。
        if sandbox_type == "default" and self._config.browser_seccomp:
            run_kwargs["security_opt"] = [f"seccomp={self._config.browser_seccomp}"]
        if self._storage_quota_supported(docker_info):
            run_kwargs["storage_opt"] = {"size": storage_size}
        if port_bindings:
            run_kwargs["ports"] = {
                f"{container_port}/tcp": host_port
                for host_port, container_port in port_bindings
            }
        # 给 browserd 的固定端口 9223 一个 docker 自动分配的宿主端口。只对 default 沙盒
        # 发布——browserd 只在 default 沙盒里启动（见 _ensure_browserd），非 default
        # （skill 专用容器）发布了也没有 browserd 监听，白占一个宿主端口。
        # 默认只绑 127.0.0.1：后端与沙盒同宿主（host 网络部署），经 loopback 即可达；
        # 端口独立于用户 dev server 端口池，LLM 永不撞它；创建后由 _ensure_browserd 探测落盘。
        # bridge 网络部署（后端在独立容器、经宿主网关 IP 访问）时，把发布地址改到宿主可达
        # 地址（配 BLADE_BROWSERD_PUBLISH_HOST，如网关 IP 或 0.0.0.0），并同步把代理连接地址
        # 配到 BLADE_BROWSERD_PROXY_HOST——browserd 已有 token 鉴权（见 browserd/auth.go），
        # 非 loopback 来源无 token 一律 403，绑到可达地址不再等于裸奔。
        #
        # 平台自己固定占用的容器内端口（browserd/appmirrord）如果跟调用方显式声明的
        # port_bindings 撞了容器端口，上面 dict 推导式已经把那条 port_bindings 记录
        # 写进了 run_kwargs["ports"]（键是 "{container_port}/tcp"）——这里 setdefault
        # 不会生效（键已存在），会直接覆盖调用方的映射，静默改写掉开发者声明的端口，
        # 沙盒建出来后开发者以为自己的端口发布了，实际上被平台的端口顶替；容器里
        # 开发者自己的进程和 browserd/appmirrord 还会在容器内部争抢同一个监听端口
        # （谁先绑成功谁赢，另一个直接起不来）。这违反"平台提供通道，不改写用户和
        # 开发者的东西"这条边界（AGENTS.md「做决定的方式」，Codex review 指出）——
        # 显式拒绝，不能悄悄覆盖。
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
        # appmirrord 无条件发布端口（不判断任何配置开关，见 _docker_appmirrord.py
        # 头注释——但"无条件"指的是没有配置开关，不是没有 sandbox_type 判断）。
        # 只对 default 沙盒发布，跟 browserd/GPU 同一条限定：_ensure_appmirrord
        # 本身在非 default 沙盒里直接跳过（sandbox_type != "default"），发布了
        # 也没有 appmirrord 监听，白占一个宿主端口和一条 Docker 代理/iptables 记录
        # （真实复现过：每个 skill 专用容器都会多占一个端口，量一大就是浪费）。
        # 部署方式与 browserd 一致：默认只绑 127.0.0.1，bridge 网络部署时用
        # BLADE_APPMIRRORD_PUBLISH_HOST 覆盖；appmirrord 自身有 token 鉴权（见
        # appmirrord/auth.go），绑到可达地址不等于裸奔。
        if sandbox_type == "default":
            if f"{APPMIRRORD_PORT}/tcp" in run_kwargs.get("ports", {}):
                raise SandboxCreateError(
                    f"port_bindings 里声明的容器内端口 {APPMIRRORD_PORT} 跟 appmirrord 固定占用"
                    f"的端口冲突，请换一个容器内端口"
                )
            appmirrord_publish_host = os.environ.get(
                "BLADE_APPMIRRORD_PUBLISH_HOST", "127.0.0.1"
            )
            run_kwargs.setdefault("ports", {})[f"{APPMIRRORD_PORT}/tcp"] = (
                appmirrord_publish_host,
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
        # GPU 直通（无条件尝试，不需要任何配置开关，跟 appmirrord 同一套哲学）：
        # appmirrord 跑 GUI 软件时纯软渲染（llvmpipe）CPU 占用比硬件渲染高一个数量级
        # （实测同一场景 170-210% vs 10%），复杂场景会真的卡到跟不上实时。宿主机探测
        # 不到 GPU render node 时静默跳过，不阻断沙盒创建；只对 default 类型沙盒生效
        # （GPU 只有配合 appmirrord 做 GUI 渲染才用得上，跟 browserd/appmirrord 现有的
        # default-only 限定一致）。只直通 render node，不给 card 控制节点，见
        # detect_dri_render_node 注释。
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
            # 持久容器会跨 session/版本复用，需要刷新状态和镜像 digest。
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
        await self._ensure_appmirrord(container, sandbox_type)

        logger.info(
            "容器已创建: id=%s, session=%s, type=%s, image=%s",
            container.short_id,
            self._session_id,
            sandbox_type,
            image,
        )
        return container
