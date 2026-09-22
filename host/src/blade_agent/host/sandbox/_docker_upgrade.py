"""Replace sleeping user sandboxes without touching their persistent files."""

from __future__ import annotations

import copy
import logging
import uuid
from typing import Any

from ._docker_persistent import (
    _build_persistent_container_name,
    _image_tag,
    _parse_semver_tag,
    _strip_image_tag,
    resolve_newest_local_sandbox_image,
)

logger = logging.getLogger(__name__)


def local_upgrade_target(client: Any, configured_image: str) -> tuple[str, tuple[int, int, int]] | None:
    """Use only locally available stable versions from the configured repository."""
    version = _parse_semver_tag(_image_tag(configured_image))
    if version is None:
        return None
    newest = resolve_newest_local_sandbox_image(client, configured_image)
    if newest is not None:
        return newest
    # The configured version itself may be newer than a sleeping container.
    client.images.get(configured_image)
    return configured_image, version


def _replacement_config(container: Any, image: str) -> dict[str, Any]:
    config = copy.deepcopy(container.attrs["Config"])
    defaults = container.image.attrs.get("Config") or {}
    # Do not pin PATH and other defaults to the previous image's values.
    inherited_env = set(defaults.get("Env") or [])
    config["Env"] = [item for item in config.get("Env") or [] if item not in inherited_env]
    for key in ("Entrypoint", "Cmd", "WorkingDir", "User", "Healthcheck", "StopSignal"):
        if config.get(key) == defaults.get(key):
            config.pop(key, None)
    config["Image"] = image
    config.pop("Hostname", None)
    host_config = copy.deepcopy(container.attrs["HostConfig"])
    # Pin anonymous volumes too: an image VOLUME must not produce an empty HOME.
    bound = {entry.split(":", 2)[1] for entry in host_config.get("Binds") or []}
    bound.update(item["Target"] for item in host_config.get("Mounts") or [])
    for mount in container.attrs.get("Mounts") or []:
        if mount["Type"] == "volume" and mount["Destination"] not in bound:
            host_config.setdefault("Binds", [])
            if host_config["Binds"] is None:
                host_config["Binds"] = []
            mode = "rw" if mount.get("RW") else "ro"
            host_config["Binds"].append(f'{mount["Name"]}:{mount["Destination"]}:{mode}')
    config["HostConfig"] = host_config
    return config


def upgrade_sleeping_container(
    client: Any, container: Any, target: tuple[str, tuple[int, int, int]],
) -> bool:
    """Run on the Docker pool under the process-local lifecycle lock.

    Docker's non-force removal, not the local lock, arbitrates a concurrent wake
    by another worker. The replacement is never started here.
    """
    import docker.errors

    container.reload()
    if container.status not in {"created", "exited"}:
        return False
    labels = container.labels or {}
    user_id = labels.get("blade.user_id")
    if (
        not user_id
        or labels.get("blade.persistent") != "true"
        or labels.get("blade.sandbox_type") != "default"
        or labels.get("blade.deploy") == "true"
        or container.name != _build_persistent_container_name(user_id, "default")
    ):
        return False
    current = container.attrs["Config"]["Image"]
    version = _parse_semver_tag(_image_tag(current))
    if version is None or version >= target[1] or _strip_image_tag(current) != _strip_image_tag(target[0]):
        return False
    # A home not backed by a volume/bind is system-layer data: never discard it.
    mounts = container.attrs.get("Mounts") or []
    if not any(m["Destination"] == "/root" and m["Type"] in {"bind", "volume"} for m in mounts):
        return False
    if container.attrs["HostConfig"].get("NetworkMode") != "bridge":
        return False

    name = container.name
    candidate_id = client.api.create_container_from_config(
        _replacement_config(container, target[0]),
        name=f"blade-upgrade-{uuid.uuid4().hex}",
    )["Id"]
    published = False
    try:
        # No force and no volume deletion. A concurrently woken container wins.
        container.remove()
        try:
            client.api.rename(candidate_id, name)
            published = True
        except docker.errors.APIError as exc:
            if exc.status_code != 409:
                raise
            # ensure() may have created the canonical container in this gap.
            client.containers.get(name)
        logger.info("已升级休眠沙盒: user=%s image=%s -> %s", user_id, current, target[0])
        return True
    finally:
        if not published:
            client.api.remove_container(candidate_id)
