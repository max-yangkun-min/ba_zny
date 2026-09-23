"""Explicit daemon-scoped device limits; Engine readback is not kernel verification."""

from __future__ import annotations

import asyncio
import logging
import re
from contextlib import nullcontext
from pathlib import PurePosixPath
from typing import Any
from urllib.parse import urlparse

from pydantic import BaseModel, ConfigDict, Field, field_validator
from ._docker_threads import docker_to_thread, sandbox_support_to_thread

logger = logging.getLogger(__name__)
IO_FIELDS = {
    "read_bps": "BlkioDeviceReadBps",
    "write_bps": "BlkioDeviceWriteBps",
    "read_iops": "BlkioDeviceReadIOps",
    "write_iops": "BlkioDeviceWriteIOps",
}
# /info capability names differ from the HostConfig/Resources field names above.
INFO_IO_FIELDS = {
    "read_bps": "BlkioReadBpsDevice",
    "write_bps": "BlkioWriteBpsDevice",
    "read_iops": "BlkioReadIOpsDevice",
    "write_iops": "BlkioWriteIOpsDevice",
}
CREATE_IO_FIELDS = {field: f"device_{field}" for field in IO_FIELDS}


def supports_device_update(info: dict[str, Any], api_version: str) -> bool:
    version = re.match(r"^(\d+)\.(\d+)\.", str(info.get("ServerVersion", "")))
    api = re.fullmatch(r"(\d+)\.(\d+)", api_version)
    return bool(
        version
        and tuple(map(int, version.groups())) >= (29, 6)
        and api
        and tuple(map(int, api.groups())) >= (1, 55)
    )


class SandboxIODeviceLimit(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")
    path: str = Field(description="Docker daemon 宿主的设备路径，不是 BA 容器内路径")
    read_bps: int = Field(gt=0, strict=True)
    write_bps: int = Field(gt=0, strict=True)
    read_iops: int = Field(gt=0, strict=True)
    write_iops: int = Field(gt=0, strict=True)

    @field_validator("path")
    @classmethod
    def device_path(cls, value: str) -> str:
        path = PurePosixPath(value)
        if not value.startswith("/dev/") or ".." in path.parts or "\x00" in value:
            raise ValueError("必须提供 daemon 宿主 /dev 下的设备绝对路径")
        return value


class SandboxIOLimits(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")
    daemon_id: str = Field(min_length=1, max_length=256)
    devices: tuple[SandboxIODeviceLimit, ...] = Field(max_length=32)

    @field_validator("devices")
    @classmethod
    def unique_devices(cls, devices: tuple[SandboxIODeviceLimit, ...]):
        if len({device.path for device in devices}) != len(devices):
            raise ValueError("IO 设备路径不能重复")
        return devices


def normalized_io(host_config: dict[str, Any]) -> dict[str, dict[str, int]]:
    return {
        key: {
            item["Path"]: int(item["Rate"])
            for item in host_config.get(key) or []
            if item["Rate"]
        }
        for key in IO_FIELDS.values()
    }


class DockerIOLimitsMixin:
    def _current_io_policy(self):
        resolver = self._config.io_limits_provider
        return resolver() if resolver is not None else self._config.io_limits

    def _io_support_failure(self, info: dict, policy: SandboxIOLimits) -> str | None:
        if not info or info.get("ID") != policy.daemon_id:
            return "daemon_mismatch"
        if str(info.get("CgroupVersion")) != "2":
            return "unsupported_cgroup"
        # Newer Engine versions omit these deprecated info booleans entirely.
        if any(
            info.get(info_key) is False
            and any(getattr(d, field) for d in policy.devices)
            for field, info_key in INFO_IO_FIELDS.items()
        ):
            return "unsupported_io_controller"
        return None

    def _fresh_io_create_options(self, client: Any) -> dict:
        # Non-null policies carry host device paths: never use the CPU probe's info cache.
        try:
            policy = self._current_io_policy()
            if policy is None:
                return {}
            info = client.info()
            if self._io_support_failure(info, policy):
                return {}
            return {
                CREATE_IO_FIELDS[field]: [
                    {"Path": d.path, "Rate": getattr(d, field)} for d in policy.devices
                ]
                for field in IO_FIELDS
            }
        except Exception:
            logger.warning(
                "沙盒 IO 状态: status=unisolated:capability_probe_failed", exc_info=True
            )
            return {}

    def _run_container_with_io_fallback(self, client: Any, kwargs: dict) -> Any:
        guard = getattr(self, "_home_mount_policy_guard", None)
        with guard() if guard is not None else nullcontext():
            return self._run_container_with_io_fallback_guarded(client, kwargs)

    def _run_container_with_io_fallback_guarded(self, client: Any, kwargs: dict) -> Any:
        import docker.errors

        policy_check = getattr(self, "_home_mount_policy_check", None)
        if policy_check is not None:
            policy_check()
        try:
            return client.containers.run(**kwargs)
        except docker.errors.APIError as exc:
            io_keys = set(CREATE_IO_FIELDS.values()) & kwargs.keys()
            paths = [item["Path"] for key in io_keys for item in kwargs[key]]
            detail = str(exc).lower()
            if not io_keys or not (
                any(
                    marker in detail
                    for marker in (
                        "blkio",
                        "block io",
                        "block i/o",
                        "io.max",
                        "throttle",
                    )
                )
                or any(path.lower() in detail for path in paths)
            ):
                raise
            endpoint = urlparse(getattr(getattr(exc, "response", None), "url", "")).path
            created = re.search(r"/containers/([0-9a-f]{64})/start$", endpoint)
            if created:
                # run() created this exact ID, but could not start it. Never remove an existing/running sandbox.
                candidate = client.containers.get(created[1])
                if candidate.name != kwargs["name"] or candidate.status != "created":
                    raise
                candidate.remove()
            elif not endpoint.endswith("/containers/create"):
                raise
            logger.warning(
                "沙盒 IO 状态: container=%s status=unisolated:create_rejected，移除 IO 参数重试",
                kwargs["name"],
            )
            for key in io_keys:
                kwargs.pop(key)
            if policy_check is not None:
                policy_check()
            return client.containers.run(**kwargs)

    def _record_io_status(self, container: Any, status: str) -> None:
        statuses = getattr(self, "_io_limit_status", None)
        if statuses is None:
            statuses = self._io_limit_status = {}
        if statuses.get(container.id) != status:
            statuses[container.id] = status
            logger.warning("沙盒 IO 状态: container=%s status=%s", container.id, status)

    async def _ensure_io_limits(self, container: Any) -> None:
        try:
            # 这个 resolver 在 server 里接的是 RuntimeSandboxLimitsStore，会同步
            # 查一次 UserDB——是数据库工作，不是 Docker 调用。放 Docker 池会让库
            # 延迟或连接池争用占满 64 个槽位；放默认 executor 会去挤聊天热路径那
            # 八个线程。两边都不能放，走 support 池。
            policy = await sandbox_support_to_thread(self._current_io_policy)
            if policy is None:
                self._record_io_status(container, "unisolated:not_configured")
                return
            info = await docker_to_thread(self._get_client().info)
            failure = self._io_support_failure(info, policy)
            if failure:
                self._record_io_status(container, f"unisolated:{failure}")
                return
            desired = {
                key: {d.path: getattr(d, field) for d in policy.devices}
                for field, key in IO_FIELDS.items()
            }
            await docker_to_thread(container.reload)
            current = normalized_io(container.attrs.get("HostConfig") or {})
            if current != desired:
                if any(
                    info.get(INFO_IO_FIELDS[field]) is False
                    and current[key] != desired[key]
                    for field, key in IO_FIELDS.items()
                ):
                    self._record_io_status(
                        container, "unisolated:unsupported_io_controller"
                    )
                    return
                api_version = str(
                    getattr(
                        getattr(getattr(container, "client", None), "api", None),
                        "_version",
                        "",
                    )
                )
                if not supports_device_update(info, api_version):
                    self._record_io_status(container, "unisolated:unsupported_update")
                    return
                # Rate=0 explicitly clears old devices; an empty list does not reset kernel rules.
                payload = {
                    key: [
                        {"Path": path, "Rate": desired[key].get(path, 0)}
                        for path in sorted(current[key].keys() | desired[key].keys())
                    ]
                    for key in IO_FIELDS.values()
                }
                await docker_to_thread(self._post_host_resources, container, payload)
                await docker_to_thread(container.reload)
            if normalized_io(container.attrs.get("HostConfig") or {}) != desired:
                self._record_io_status(container, "unisolated:readback_mismatch")
                return
            self._record_io_status(
                container,
                "configured_unverified"
                if policy.devices
                else "unisolated:explicitly_cleared",
            )
        except asyncio.CancelledError:
            self._record_io_status(container, "unisolated:application_interrupted")
            raise
        except Exception:
            self._record_io_status(container, "unisolated:apply_failed")
            logger.warning("沙盒 IO 配置应用失败，继续使用现有限制", exc_info=True)
