"""Helpers for Docker sandbox runtime configuration."""

from __future__ import annotations

import os
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable


@dataclass(frozen=True, slots=True)
class CurrentContainerMount:
    destination: Path
    source: Path
    type: str
    name: str | None = None


def safe_resolve_dir(path: Path, label: str) -> Path:
    """Resolve a directory path while rejecting symlink mount points."""
    if path.is_symlink():
        raise ValueError(f"{label} 是符号链接，拒绝挂载: {path} -> {path.resolve()}")
    resolved = path.resolve()
    if not resolved.exists():
        raise ValueError(f"{label} 路径不存在: {path}")
    if not resolved.is_dir():
        raise ValueError(f"{label} 不是目录: {resolved}")
    return resolved


def collect_container_env(
    *,
    home: str,
    prefixes: Sequence[str],
    environ: Mapping[str, str],
    proxy_env_keys: set[str],
    rewrite_proxy: Callable[[str], str],
) -> dict[str, str]:
    env: dict[str, str] = {"HOME": home}
    if not prefixes:
        return env
    for key, value in environ.items():
        if not any(key.startswith(prefix) for prefix in prefixes):
            continue
        env[key] = rewrite_proxy(value) if key in proxy_env_keys else value
    return env


def resolve_mount_source(
    target_path: Path,
    mounts: Sequence[CurrentContainerMount],
) -> Path | None:
    resolved = target_path.resolve()
    sorted_mounts = sorted(mounts, key=lambda mount: len(mount.destination.parts), reverse=True)
    for mount in sorted_mounts:
        try:
            rel = resolved.relative_to(mount.destination)
        except ValueError:
            continue
        return mount.source / rel
    return None


def remap_to_host_from_env(
    container_path: Path,
    *,
    container_project_root: Path | None = None,
    environ: Mapping[str, str] = os.environ,
) -> Path | None:
    """Map a path inside the server container to the configured host project root."""

    host_dir = environ.get("BLADE_AGENT_HOST_DIR", "").strip()
    if not host_dir or host_dir == ".":
        return None
    root = container_project_root or Path.cwd()
    try:
        rel = container_path.relative_to(root)
    except ValueError:
        return None
    return Path(host_dir) / rel


def resolve_host_path(
    target_path: Path,
    mounts: Sequence[CurrentContainerMount],
    *,
    running_in_container: bool,
    label: str,
) -> Path:
    """Resolve a container path to the real host path used for bind mounts.

    A source-mounted server can also carry data mounts such as ``/app/workspace``.
    Those explicit Docker mounts are more specific than ``BLADE_AGENT_HOST_DIR``;
    remapping the data path through the source checkout silently points sibling
    sandboxes at an empty directory.
    """
    if running_in_container:
        mounted_source = resolve_mount_source(target_path, mounts)
        if mounted_source is not None:
            return mounted_source

    remapped = remap_to_host_from_env(target_path)
    if remapped is not None:
        return remapped
    if running_in_container:
        raise ValueError(f"{label} 路径未出现在当前容器挂载中，拒绝继续: {target_path}")
    return target_path


def resolve_host_bind_path(target_path: Path, client: Any, label: str) -> Path:
    """Return the host-visible path to use for Docker bind mounts."""

    resolved = safe_resolve_dir(target_path, label)
    running_in_container = current_container_id() is not None
    mounts = load_current_container_mounts(client) if running_in_container else ()
    return resolve_host_path(
        resolved,
        mounts,
        running_in_container=running_in_container,
        label=label,
    )


def resolve_container_user() -> str:
    return "0:0"


def load_current_container_mounts(client: Any) -> tuple[CurrentContainerMount, ...]:
    container_id = current_container_id()
    if container_id is None:
        return ()
    raw = client.api.inspect_container(container_id)
    mounts: list[CurrentContainerMount] = []
    for item in raw.get("Mounts", []):
        source = str(item.get("Source", "")).strip()
        destination = str(item.get("Destination", "")).strip()
        if not source or not destination:
            continue
        mounts.append(
            CurrentContainerMount(
                destination=Path(destination),
                source=Path(source),
                type=str(item.get("Type", "")),
                name=str(item.get("Name")) if item.get("Name") else None,
            )
        )
    return tuple(mounts)


def is_running_in_container() -> bool:
    if Path("/.dockerenv").exists() or Path("/run/.containerenv").exists():
        return True

    proc_1_environ = Path("/proc/1/environ")
    if proc_1_environ.exists():
        try:
            data = proc_1_environ.read_bytes().lower()
        except OSError:
            data = b""
        if b"container=" in data:
            return True

    cgroup_path = Path("/proc/1/cgroup")
    if not cgroup_path.exists():
        return False
    cgroup_text = cgroup_path.read_text(encoding="utf-8", errors="ignore").lower()
    indicators = ("docker", "containerd", "kubepods", "libpod", "lxc")
    return any(indicator in cgroup_text for indicator in indicators)


def current_container_id() -> str | None:
    if not is_running_in_container():
        return None

    hostname = os.environ.get("HOSTNAME", "").strip()
    candidate = _extract_container_id(hostname)
    if candidate is not None:
        return candidate

    cgroup_path = Path("/proc/self/cgroup")
    if not cgroup_path.exists():
        return None
    for line in cgroup_path.read_text(encoding="utf-8", errors="ignore").splitlines():
        for chunk in line.replace(".scope", "").replace(":", "/").split("/"):
            candidate = _extract_container_id(chunk.strip())
            if candidate is not None:
                return candidate
    return None


def _looks_like_container_id(value: str) -> bool:
    if len(value) < 12 or len(value) > 64:
        return False
    return all(ch in "0123456789abcdef" for ch in value.lower())


def _extract_container_id(value: str) -> str | None:
    normalized = value.strip().lower()
    if _looks_like_container_id(normalized):
        return normalized
    matches = re.findall(r"[0-9a-f]{12,64}", normalized)
    if not matches:
        return None
    return max(matches, key=len)
