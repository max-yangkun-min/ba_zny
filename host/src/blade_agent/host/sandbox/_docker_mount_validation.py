"""Persistent Docker sandbox mount validation helpers."""

from __future__ import annotations

import logging
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any, TypeVar

from ..container_paths import container_workspace_path
from ._docker_file_daemon import DAEMON_MOUNT_PATH
from ._docker_agent_home import GLOBAL_SKILLS_DIR
from .docker_bg import (
    BACKGROUND_MOUNT_PATH,
    BG_WRAPPER_CONTAINER_PATH,
    SUPERVISOR_CONTAINER_PATH,
)
from .docker_runtime import (
    current_container_id,
    load_current_container_mounts,
    resolve_host_bind_path,
    resolve_host_path,
    safe_resolve_dir,
)

if TYPE_CHECKING:
    import docker.models.containers

logger = logging.getLogger(__name__)

SKILLS_MOUNT_PATH = "/opt/blade/skills"
CONTAINER_HOME = "/root"
CreateError = TypeVar("CreateError", bound=Exception)

#: extra_app_mounts 容器内路径的约定俗成前缀（appmirrord 的 APPMIRRORD_APP_ROOT
#: 默认值，见 appmirrord/main.go），仅用于 persistent_container_mount_mismatch
#: 的反向核对启发式——Python 侧不强制这条约定，只是文档约定的默认值。
_APPMIRRORD_APP_ROOT_PREFIX = "/opt/apps/"


@dataclass(frozen=True)
class PersistentMountMismatch:
    """Describe the first persistent mount that differs from the current spec."""

    destination: str
    expected_source: str
    actual: dict[str, Any] | None

    @property
    def is_legacy_copy_only_skills(self) -> bool:
        """The pre-bind-mount container layout can be migrated after it goes idle."""
        return self.destination == GLOBAL_SKILLS_DIR and self.actual is None


def raise_on_persistent_home_mount_mismatch(
    mismatch: PersistentMountMismatch | None,
    container: Any,
    name: str,
    create_error_cls: type[CreateError],
) -> None:
    if mismatch is None or mismatch.destination != CONTAINER_HOME:
        return
    old_id = container.id or container.short_id or name
    actual_source = (
        str(mismatch.actual.get("Source") or "")
        if mismatch.actual is not None
        else "未挂载"
    )
    raise create_error_cls(
        "持久沙盒用户目录挂载与 Blade OS 权威目录不一致；"
        "为避免用户文件丢失，旧容器和目录均已保留，不会自动重建或迁移。"
        "请先 drain 所有旧 blade-agent 实例，再由运维人员一次性搬迁目录后"
        f"重建容器: container={old_id}, actual={actual_source}, "
        f"expected={mismatch.expected_source}"
    )


def is_mount_start_error(exc: BaseException) -> bool:
    message = str(exc).lower()
    return (
        "error mounting" in message
        or "mount src=" in message
        or "not a directory" in message
        or "are you trying to mount a directory onto a file" in message
        or ("chdir to cwd" in message and "no such file or directory" in message)
    )


def persistent_container_mount_mismatch(
    provider: Any,
    container: docker.models.containers.Container,
    sandbox_type: str,
    create_error_cls: type[CreateError],
) -> bool:
    return persistent_container_mount_mismatch_detail(
        provider, container, sandbox_type, create_error_cls
    ) is not None


def persistent_container_mount_mismatch_detail(
    provider: Any,
    container: docker.models.containers.Container,
    sandbox_type: str,
    create_error_cls: type[CreateError],
) -> PersistentMountMismatch | None:
    expected = expected_persistent_mount_sources(
        provider, sandbox_type, create_error_cls
    )
    mounts = {
        str(item.get("Destination") or ""): item
        for item in container.attrs.get("Mounts", []) or []
        if item.get("Destination") and item.get("Source")
    }
    mismatches: list[PersistentMountMismatch] = []
    for destination, source in expected.items():
        actual = mounts.get(destination)
        if (
            actual is None
            or str(actual.get("Source") or "") != source
            or (destination == GLOBAL_SKILLS_DIR and actual.get("RW") is not False)
        ):
            mismatch = PersistentMountMismatch(destination, source, actual)
            mismatches.append(mismatch)
            logger.info(
                "持久沙盒容器挂载不匹配: destination=%s expected=%s actual=%s "
                "legacy_copy_only_skills=%s",
                destination,
                source,
                actual,
                mismatch.is_legacy_copy_only_skills,
            )
    # 反向核对：extra_app_mounts 被从配置里整条移除/清空时，上面的正向核对看不
    # 出来——expected 里只是少了那一条 key，不代表实际容器上的旧挂载会跟着消失，
    # Docker 不会自动收回一个已创建容器的挂载，只有重建才行。真实后果：licensed
    # 软件从 BLADE_APPMIRRORD_EXTRA_APP_MOUNT 里撤下之后，沙盒容器里其实还留着，
    # 直到有人手工删容器。
    #
    # 不能直接"expected 之外的挂载一律判不匹配"——expected 本身就会因为
    # provider 状态不同而少算某些核心挂载（比如 BACKGROUND_MOUNT_PATH 只在
    # _needs_background_bind_mount() 为真时才出现在 expected 里，同一个持久
    # 容器换一个不需要它的会话来复用时，容器上仍然可能留着这条历史挂载，这是
    # 已经接受、要容忍的情况，不该触发重建），直接这么判会把这类正常场景也
    # 误杀掉。只用 extra_app_mounts 的目的地约定俗成落在 APPMIRRORD_APP_ROOT
    # 前缀下（默认 /opt/apps，见 docs/specs/260721-generic-gui-app-mirror/
    # deployment.html 第 4 节"容器内路径约定"）这条来缩小范围：容器上任何一个
    # 落在这个前缀下、但不在当前配置的 extra_app_mounts 目的地集合里的挂载，
    # 才判定为被移除的旧 extra_app_mount。这是按文档约定的启发式，不是强校验——
    # 部署方把 APPMIRRORD_APP_ROOT 改成非默认值时探测不到，如实记录这个局限，
    # 不假装靠路径前缀能覆盖所有情况。
    current_extra_destinations = {
        container_path for _, container_path in provider._extra_app_mounts
    }
    stale_extra = [
        destination
        for destination in mounts
        if (
            destination.startswith(_APPMIRRORD_APP_ROOT_PREFIX)
            # 直接挂在 app root 本身（不带尾部斜杠，比如 <host>:/opt/apps）
            # 这条合法配置，startswith 前缀（带尾斜杠）匹配不上自己——
            # "/opt/apps" 比 "/opt/apps/" 短，不满足 startswith。撤掉这条
            # 挂载时会被反向核对漏掉，旧的（可能是 licensed 软件）挂载会在
            # 持久容器里一直留到有人手工删容器（Codex review 指出）。
            or destination == _APPMIRRORD_APP_ROOT_PREFIX.rstrip("/")
        )
        and destination not in current_extra_destinations
    ]
    if stale_extra:
        logger.info(
            "持久沙盒容器上存在已从配置移除的 extra_app_mount 挂载: %s",
            stale_extra,
        )
        # 用空字符串占位 expected_source：这类挂载的问题是"不该存在"，不是
        # "指向了错误的 source"，没有对应的期望值可填。is_legacy_copy_only_skills
        # 只在 destination == GLOBAL_SKILLS_DIR 时可能为真，这里的 destination
        # 落在 APPMIRRORD_APP_ROOT 前缀下，恒为 False，不会被下面的"优先非
        # legacy"选择逻辑意外延后处理。
        mismatches.extend(
            PersistentMountMismatch(destination, "", mounts.get(destination))
            for destination in stale_extra
        )
    if not mismatches:
        return None
    # User HOME owns persistent data. Never let a simultaneous replaceable
    # control/skills mismatch hide it and send the container down rebuild path.
    home_mismatch = next(
        (mismatch for mismatch in mismatches if mismatch.destination == CONTAINER_HOME),
        None,
    )
    if home_mismatch is not None:
        return home_mismatch
    # A legacy skills directory is deferrable only when it is the sole drift.
    # Never let it hide a simultaneous unsafe workspace/control mount change.
    return next(
        (mismatch for mismatch in mismatches if not mismatch.is_legacy_copy_only_skills),
        mismatches[0],
    )


def expected_persistent_mount_sources(
    provider: Any,
    sandbox_type: str,
    create_error_cls: type[CreateError],
) -> dict[str, str]:
    del sandbox_type
    container_id = current_container_id()
    if container_id is None:
        current_mounts = ()
    else:
        try:
            current_mounts = load_current_container_mounts(provider._get_client())
        except Exception as exc:
            raise create_error_cls(
                f"无法读取当前容器挂载信息，拒绝继续复用持久 sandbox: {exc}"
            ) from exc
    running_in_container = container_id is not None

    try:
        workspace_resolved = safe_resolve_dir(provider._root, "workspace")
        workspace_str = str(
            resolve_host_path(
                workspace_resolved,
                current_mounts,
                running_in_container=running_in_container,
                label="workspace",
            )
        )
    except ValueError as exc:
        raise create_error_cls(str(exc)) from exc

    if provider._builtin_skills_source_root is None:
        raise create_error_cls("仓库 builtin/skills 目录不存在")
    try:
        builtin_skills_source = resolve_host_bind_path(
            provider._builtin_skills_source_root,
            provider._get_client(),
            "builtin_skills",
        )
    except ValueError as exc:
        raise create_error_cls(str(exc)) from exc

    expected = {
        GLOBAL_SKILLS_DIR: str(builtin_skills_source),
        SUPERVISOR_CONTAINER_PATH: str(
            provider._supervisor_mount_source(
                current_mounts=current_mounts,
                running_in_container=running_in_container,
            )
        ),
        BG_WRAPPER_CONTAINER_PATH: str(
            provider._bg_wrapper_mount_source(
                current_mounts=current_mounts,
                running_in_container=running_in_container,
            )
        ),
    }
    if provider._user_home_host_path is None:
        expected[DAEMON_MOUNT_PATH] = str(provider._daemon_run_root)
    if provider._needs_background_bind_mount():
        expected[BACKGROUND_MOUNT_PATH] = str(
            provider._bg_logs_mount_source(
                current_mounts=current_mounts,
                running_in_container=running_in_container,
            )
        )
    if provider._user_home_host_path is None:
        expected[str(Path(container_workspace_path(provider._session_id)).parent)] = (
            str(Path(workspace_str).parent)
        )
    if provider._skills_root is not None:
        try:
            skills_resolved = safe_resolve_dir(provider._skills_root, "skills_root")
            skills_str = str(
                resolve_host_path(
                    skills_resolved,
                    current_mounts,
                    running_in_container=running_in_container,
                    label="skills_root",
                )
            )
        except ValueError as exc:
            raise create_error_cls(str(exc)) from exc
        expected[SKILLS_MOUNT_PATH] = skills_str
    if provider._user_home_host_path is not None:
        try:
            user_home_source = resolve_host_bind_path(
                Path(provider._user_home_host_path),
                provider._get_client(),
                "user_home_host_path",
            )
        except ValueError as exc:
            raise create_error_cls(str(exc)) from exc
        expected[CONTAINER_HOME] = str(user_home_source)
    for host_path, container_path in provider._extra_app_mounts:
        # 同 docker_container_create.py 里的解析方式：extra_app_mounts 的 host_path
        # 就是 blade-agent 自己容器视角下能直接看到的路径，不走 _remap_to_host——
        # 少了这一条，BLADE_APPMIRRORD_EXTRA_APP_MOUNT 配置变化（新增/改路径）时，
        # 已存在的持久容器会被无限期复用，沙盒里永远看不到新挂的应用目录，
        # computer launch 找不到目标，只能靠人工删容器才能生效。
        try:
            extra_resolved = safe_resolve_dir(
                Path(host_path), f"extra_app_mount:{container_path}"
            )
        except ValueError as exc:
            raise create_error_cls(str(exc)) from exc
        expected[container_path] = str(extra_resolved)
    return expected
