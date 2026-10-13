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

CONTAINER_HOME = "/root"
CreateError = TypeVar("CreateError", bound=Exception)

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


def has_retired_app_port(container: Any, requested: tuple[tuple[int, int], ...]) -> bool:
    """Recognize the old ephemeral appmirrord binding, preserving user ports."""
    bindings = (container.attrs.get("HostConfig") or {}).get("PortBindings") or {}
    if "9224/tcp" not in bindings:
        return False
    expected_host_ports = {str(host) for host, port in requested if port == 9224}
    return not any(
        str(binding.get("HostPort") or "") in expected_host_ports
        for binding in (bindings["9224/tcp"] or [])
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
    # Docker cannot remove a bind mount from an existing container. Containers
    # created before appmirrord was removed must not keep exposing host apps.
    for destination, actual in mounts.items():
        if destination == "/opt/apps" or destination.startswith("/opt/apps/"):
            mismatches.append(PersistentMountMismatch(destination, "", actual))
            logger.info("持久沙盒容器仍有已下线的应用挂载: destination=%s", destination)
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
    return expected
