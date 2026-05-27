"""Persistent Docker sandbox helpers."""

from __future__ import annotations

import asyncio
import re
from dataclasses import dataclass
from typing import Any

LABEL_PERSISTENT = "blade.persistent"
LABEL_USER_ID = "blade.user_id"

_CONTAINER_NAME_SAFE = re.compile(r"[^a-zA-Z0-9_.-]+")

_persistent_container_locks: dict[tuple[str, str], asyncio.Lock] = {}
_persistent_deps_installed: set[tuple[str, str, str, str]] = set()


def _sanitize_container_name_part(value: str, fallback: str) -> str:
    sanitized = _CONTAINER_NAME_SAFE.sub("-", value).strip("-") or fallback
    if not sanitized[:1].isalnum():
        sanitized = f"b-{sanitized}"
    return sanitized


def _build_persistent_container_name(user_id: str, sandbox_type: str) -> str:
    sanitized_user = _sanitize_container_name_part(user_id, "anon")
    sanitized_type = _sanitize_container_name_part(sandbox_type, "default")
    return f"blade-user-{sanitized_user}-{sanitized_type}"[:253]


def _build_user_home_volume_name(user_id: str) -> str:
    return f"blade-home-{_sanitize_container_name_part(user_id, 'anon')}"[:253]


def _persistent_lock_key(user_id: str, sandbox_type: str) -> tuple[str, str]:
    return (user_id, sandbox_type)


@dataclass(frozen=True, slots=True)
class ResetResult:
    success: bool
    removed_containers: int = 0
    removed_volume: bool = False
    cleared_memo: int = 0
    error_msg: str | None = None
    failed_container: str | None = None


def _container_name(container: Any) -> str:
    return str(getattr(container, "name", "") or getattr(container, "id", "") or getattr(container, "short_id", ""))


async def reset_user_computer(user_id: str, client: Any) -> ResetResult:
    import docker.errors

    volume_name = _build_user_home_volume_name(user_id)
    label_filters = {
        "label": [
            f"{LABEL_USER_ID}={user_id}",
            f"{LABEL_PERSISTENT}=true",
        ],
    }
    try:
        by_label = await asyncio.to_thread(client.containers.list, all=True, filters=label_filters)
        by_volume = await asyncio.to_thread(client.containers.list, all=True, filters={"volume": volume_name})
    except Exception as exc:
        return ResetResult(success=False, error_msg=f"Failed to locate persistent containers: {exc}")

    targets: dict[str, Any] = {}
    for container in [*by_label, *by_volume]:
        targets[_container_name(container)] = container

    removed_containers = 0
    removed_container_ids: set[str] = set()
    for container in targets.values():
        name = _container_name(container)
        cid: str = container.id or container.short_id or ""
        try:
            await asyncio.to_thread(container.remove, force=True)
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
        volume = await asyncio.to_thread(client.volumes.get, volume_name)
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
            await asyncio.to_thread(volume.remove, force=True)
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
