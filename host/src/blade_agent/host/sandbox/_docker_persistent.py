"""Persistent Docker sandbox helpers."""

from __future__ import annotations

import asyncio
import logging
import re
from dataclasses import dataclass
from typing import Any
from ._docker_threads import docker_to_thread

LABEL_PERSISTENT = "blade.persistent"
LABEL_USER_ID = "blade.user_id"
LABEL_TYPE = "blade.sandbox_type"

_CONTAINER_NAME_SAFE = re.compile(r"[^a-zA-Z0-9_.-]+")
_SEMVER_TAG = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)$")

_persistent_container_locks: dict[tuple[str, str], asyncio.Lock] = {}
_persistent_deps_installed: set[tuple[str, str, str, str]] = set()
logger = logging.getLogger(__name__)


def _sanitize_container_name_part(value: str, fallback: str) -> str:
    sanitized = _CONTAINER_NAME_SAFE.sub("-", value).strip("-") or fallback
    if not sanitized[:1].isalnum():
        sanitized = f"b-{sanitized}"
    return sanitized


def _build_persistent_container_name(user_id: str, sandbox_type: str, session_id: str | None = None) -> str:
    sanitized_user = _sanitize_container_name_part(user_id, "anon")
    sanitized_type = _sanitize_container_name_part(sandbox_type, "default")
    if session_id is None:
        return f"blade-user-{sanitized_user}-{sanitized_type}"[:253]
    sanitized_session = _sanitize_container_name_part(session_id, "session")
    return f"blade-user-{sanitized_user}-{sanitized_type}-{sanitized_session}"[:253]


def _build_user_home_volume_name(user_id: str) -> str:
    return f"blade-home-{_sanitize_container_name_part(user_id, 'anon')}"[:253]


def _persistent_lock_key(user_id: str, sandbox_type: str) -> tuple[str, str]:
    return (user_id, sandbox_type)


def persistent_container_lock(user_id: str, sandbox_type: str = "default") -> asyncio.Lock:
    """Return the lifecycle lock shared by ensure, reap, and user actions."""
    key = _persistent_lock_key(user_id, sandbox_type)
    return _persistent_container_locks.setdefault(key, asyncio.Lock())


@dataclass(frozen=True, slots=True)
class ResetResult:
    success: bool
    removed_containers: int = 0
    removed_volume: bool = False
    cleared_memo: int = 0
    error_msg: str | None = None
    failed_container: str | None = None


@dataclass(frozen=True, slots=True)
class UpgradeResult:
    success: bool
    target_version: str | None = None
    previous_version: str | None = None
    removed_containers: int = 0
    removed_volume: bool = False
    cleared_memo: int = 0
    error_msg: str | None = None
    failed_container: str | None = None


@dataclass(frozen=True, slots=True)
class RestartResult:
    success: bool
    removed_containers: int = 0
    cleared_memo: int = 0
    error_msg: str | None = None
    failed_container: str | None = None


def _container_name(container: Any) -> str:
    return str(getattr(container, "name", "") or getattr(container, "id", "") or getattr(container, "short_id", ""))


def _container_labels(container: Any) -> dict[str, str]:
    labels = getattr(container, "labels", None)
    if isinstance(labels, dict):
        return {str(key): str(value) for key, value in labels.items()}
    attrs = getattr(container, "attrs", None) or {}
    config = attrs.get("Config", {})
    attr_labels = config.get("Labels", {})
    if isinstance(attr_labels, dict):
        return {str(key): str(value) for key, value in attr_labels.items()}
    return {}


def _strip_image_tag(image: str) -> str:
    slash_index = image.rfind("/")
    colon_index = image.rfind(":")
    if colon_index > slash_index:
        return image[:colon_index]
    return image


def _image_tag(image: str | None) -> str | None:
    if not image:
        return None
    tail = image.rsplit("/", 1)[-1]
    if ":" not in tail:
        return None
    return tail.rsplit(":", 1)[-1]


def _parse_semver_tag(tag: str | None) -> tuple[int, int, int] | None:
    if tag is None:
        return None
    match = _SEMVER_TAG.match(tag)
    if match is None:
        return None
    return tuple(int(part) for part in match.groups())


def resolve_newest_local_sandbox_image(
    client: Any,
    configured_image: str,
) -> tuple[str, tuple[int, int, int]] | None:
    configured_version = _parse_semver_tag(_image_tag(configured_image))
    repo = _strip_image_tag(configured_image)
    candidates: list[tuple[tuple[int, int, int], str, str]] = []
    images = client.images.list(name=repo)
    if not images:
        return None
    # The Docker daemon may run on a different machine than this Python host.
    try:
        platform = client.info()
        aliases = {"x86_64": "amd64", "aarch64": "arm64"}
        architecture = aliases.get(platform.get("Architecture"), platform.get("Architecture"))
        operating_system = platform.get("OSType")
    except Exception as exc:
        logger.warning("Cannot read Docker platform; keeping configured sandbox image (%s)", type(exc).__name__)
        return None
    if not architecture or not operating_system:
        return None
    for image in images:
        metadata = image.attrs
        image_arch = aliases.get(metadata.get("Architecture"), metadata.get("Architecture"))
        if image_arch != architecture or metadata.get("Os") != operating_system:
            continue
        for full_ref in getattr(image, "tags", None) or []:
            if not full_ref.startswith(f"{repo}:"):
                continue
            tag = full_ref.removeprefix(f"{repo}:")
            version = _parse_semver_tag(tag)
            if version is not None:
                candidates.append((version, full_ref, tag))
    if not candidates:
        return None
    version, full_ref, _tag = max(candidates, key=lambda item: item[0])
    if configured_version is not None and version <= configured_version:
        return None
    return full_ref, version


async def _locate_persistent_containers(
    user_id: str,
    client: Any,
    sandbox_type: str | None = None,
) -> tuple[list[Any] | None, str | None]:
    volume_name = _build_user_home_volume_name(user_id)
    label_filters = {
        "label": [
            f"{LABEL_USER_ID}={user_id}",
            f"{LABEL_PERSISTENT}=true",
        ],
    }
    try:
        by_label = await docker_to_thread(client.containers.list, all=True, filters=label_filters)
        by_volume = await docker_to_thread(client.containers.list, all=True, filters={"volume": volume_name})
    except Exception as exc:
        return None, f"Failed to locate persistent containers: {exc}"

    targets: dict[str, Any] = {}
    for container in [*by_label, *by_volume]:
        if sandbox_type is not None and _container_labels(container).get(LABEL_TYPE, "default") != sandbox_type:
            continue
        targets[_container_name(container)] = container
    return list(targets.values()), None


async def locate_persistent_containers(
    user_id: str,
    client: Any,
    sandbox_type: str | None = None,
) -> tuple[list[Any] | None, str | None]:
    """Expose the exact container target set used by lifecycle operations."""
    return await _locate_persistent_containers(user_id, client, sandbox_type)


def _locate_persistent_containers_sync(user_id: str, client: Any) -> list[Any]:
    volume_name = _build_user_home_volume_name(user_id)
    label_filters = {
        "label": [
            f"{LABEL_USER_ID}={user_id}",
            f"{LABEL_PERSISTENT}=true",
        ],
    }
    by_label = client.containers.list(all=True, filters=label_filters)
    by_volume = client.containers.list(all=True, filters={"volume": volume_name})

    targets: dict[str, Any] = {}
    for container in [*by_label, *by_volume]:
        targets[_container_name(container)] = container
    return list(targets.values())


def _select_oldest_container_image_tag(containers: list[Any]) -> str | None:
    semver_tags: list[tuple[tuple[int, int, int], str]] = []
    fallback_tags: list[str] = []
    for container in containers:
        attrs = getattr(container, "attrs", None) or {}
        tag = _image_tag(attrs.get("Config", {}).get("Image"))
        if tag is None:
            continue
        version = _parse_semver_tag(tag)
        if version is None:
            fallback_tags.append(tag)
        else:
            semver_tags.append((version, tag))
    if semver_tags:
        return min(semver_tags, key=lambda item: item[0])[1]
    return fallback_tags[0] if fallback_tags else None


def read_persistent_container_version(
    user_id: str, client: Any, sandbox_type: str | None = "default"
) -> str | None:
    containers: list[Any] = []
    get_error: Exception | None = None
    if sandbox_type is not None:
        name = _build_persistent_container_name(user_id, sandbox_type)
        try:
            containers.append(client.containers.get(name))
        except Exception as exc:
            get_error = exc

    try:
        for container in _locate_persistent_containers_sync(user_id, client):
            if (
                sandbox_type is None
                or _container_labels(container).get(LABEL_TYPE, sandbox_type)
                == sandbox_type
            ):
                containers.append(container)
    except Exception:
        if not containers:
            if get_error is not None:
                raise get_error
            raise

    targets: dict[str, Any] = {}
    for container in containers:
        targets[_container_name(container)] = container
    if not targets:
        if get_error is not None:
            raise get_error
        return None
    return _select_oldest_container_image_tag(list(targets.values()))


async def read_persistent_home_mount_mode(user_id: str, client: Any) -> str | None:
    """Return the existing HOME mount mode, rejecting mixed or unknown layouts."""
    containers, error = await _locate_persistent_containers(user_id, client)
    if error is not None:
        raise RuntimeError(error)
    modes: set[str] = set()
    volume_name = _build_user_home_volume_name(user_id)
    for container in containers or []:
        mounts = (getattr(container, "attrs", None) or {}).get("Mounts") or []
        home = next((mount for mount in mounts if mount.get("Destination") == "/root"), None)
        if home is None:
            raise RuntimeError(f"持久沙盒 {_container_name(container)} 缺少 HOME 挂载")
        if home.get("Type") == "volume" and home.get("Name") == volume_name:
            modes.add("volume")
        elif home.get("Type") == "bind":
            modes.add("bind")
        else:
            raise RuntimeError(f"持久沙盒 {_container_name(container)} 的 HOME 挂载来源无法确认")
    if len(modes) > 1:
        raise RuntimeError("持久沙盒的 HOME 挂载方式不一致，请先检查用户文件")
    return next(iter(modes), None)


def read_persistent_container_image(
    user_id: str, client: Any, sandbox_type: str = "default"
) -> str | None:
    """Return the image reference used by the user's persistent container."""
    name = _build_persistent_container_name(user_id, sandbox_type)
    targets: dict[str, Any] = {}
    try:
        container = client.containers.get(name)
        targets[_container_name(container)] = container
    except Exception:
        pass
    for container in _locate_persistent_containers_sync(user_id, client):
        if _container_labels(container).get(LABEL_TYPE, sandbox_type) == sandbox_type:
            targets[_container_name(container)] = container
    if not targets:
        return None
    for container in targets.values():
        image = (getattr(container, "attrs", None) or {}).get("Config", {}).get("Image")
        if image:
            return str(image)
    return None


async def reset_user_computer(user_id: str, client: Any) -> ResetResult:
    import docker.errors

    volume_name = _build_user_home_volume_name(user_id)
    containers, error_msg = await _locate_persistent_containers(user_id, client)
    if error_msg is not None:
        return ResetResult(success=False, error_msg=error_msg)

    removed_containers = 0
    removed_container_ids: set[str] = set()
    for container in containers or []:
        name = _container_name(container)
        cid: str = container.id or container.short_id or ""
        try:
            await docker_to_thread(container.remove, force=True)
            removed_containers += 1
            if cid:
                removed_container_ids.add(cid)
        except Exception as exc:
            return ResetResult(
                success=False,
                removed_containers=removed_containers,
                error_msg=f"Failed to remove persistent container {name}: {exc}",
                failed_container=name,
            )

    removed_volume = False
    try:
        volume = await docker_to_thread(client.volumes.get, volume_name)
    except docker.errors.NotFound:
        volume = None
    except Exception as exc:
        return ResetResult(
            success=False,
            removed_containers=removed_containers,
            error_msg=f"Failed to locate user computer volume {volume_name}: {exc}",
        )
    if volume is not None:
        try:
            await docker_to_thread(volume.remove, force=True)
            removed_volume = True
        except Exception as exc:
            return ResetResult(
                success=False,
                removed_containers=removed_containers,
                removed_volume=False,
                error_msg=f"Failed to remove user computer volume {volume_name}: {exc}",
            )

    cleared_memo = 0
    for key in list(_persistent_deps_installed):
        if key[0] in removed_container_ids:
            _persistent_deps_installed.remove(key)
            cleared_memo += 1
    return ResetResult(
        success=True,
        removed_containers=removed_containers,
        removed_volume=removed_volume,
        cleared_memo=cleared_memo,
    )


async def restart_user_computer(
    user_id: str,
    client: Any,
    *,
    recreate: bool = True,
    sandbox_type: str | None = "default",
    lock: asyncio.Lock | None = None,
) -> RestartResult:
    """Restart persistent containers without touching the user's home volume."""
    if lock is None:
        lifecycle_lock = persistent_container_lock(user_id)
        async with lifecycle_lock:
            return await restart_user_computer(
                user_id,
                client,
                recreate=recreate,
                sandbox_type=sandbox_type,
                lock=lifecycle_lock,
            )

    containers, error_msg = await _locate_persistent_containers(
        user_id,
        client,
        sandbox_type=sandbox_type,
    )
    if error_msg is not None:
        return RestartResult(success=False, error_msg=error_msg)

    removed_containers = 0
    removed_container_ids: set[str] = set()
    for container in containers or []:
        name = _container_name(container)
        cid: str = container.id or container.short_id or ""
        try:
            if not recreate:
                if getattr(container, "status", None) == "paused":
                    await docker_to_thread(container.unpause)
                await docker_to_thread(container.restart)
            else:
                try:
                    await docker_to_thread(container.stop)
                except Exception:
                    logger.debug("停止持久沙盒容器 %s 失败，继续强制移除", name, exc_info=True)
                await docker_to_thread(container.remove, force=True)
                removed_containers += 1
                if cid:
                    removed_container_ids.add(cid)
        except Exception as exc:
            return RestartResult(
                success=False,
                removed_containers=removed_containers,
                error_msg=f"Failed to restart persistent container {name}: {exc}",
                failed_container=name,
            )

    cleared_memo = 0
    for key in list(_persistent_deps_installed):
        if key[0] in removed_container_ids:
            _persistent_deps_installed.remove(key)
            cleared_memo += 1
    return RestartResult(
        success=True,
        removed_containers=removed_containers,
        cleared_memo=cleared_memo,
    )


async def upgrade_user_computer(
    user_id: str,
    client: Any,
    target_version: str | None = None,
    *,
    lock: asyncio.Lock | None = None,
) -> UpgradeResult:
    previous_version: str | None = None
    try:
        previous_version = await docker_to_thread(
            read_persistent_container_version, user_id, client
        )
    except RuntimeError as exc:
        return UpgradeResult(success=False, target_version=target_version, error_msg=str(exc))
    except Exception:
        previous_version = None

    restart_result = await restart_user_computer(
        user_id, client, sandbox_type=None, lock=lock
    )
    return UpgradeResult(
        success=restart_result.success,
        target_version=target_version,
        previous_version=previous_version,
        removed_containers=restart_result.removed_containers,
        removed_volume=False,
        cleared_memo=restart_result.cleared_memo,
        error_msg=restart_result.error_msg,
        failed_container=restart_result.failed_container,
    )
