"""Computer lifecycle mixin: reset / upgrade / status / orphan reap."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any

from ._engine_helpers import build_sandbox_config
from .sandbox import DockerSandboxProvider
from .sandbox.docker import (
    ResetResult,
    RestartResult,
    UpgradeResult,
    read_persistent_container_image,
    read_persistent_container_version,
    persistent_container_lock,
    resolve_newest_local_sandbox_image,
    reset_user_computer as reset_docker_user_computer,
    restart_user_computer as restart_docker_user_computer,
    upgrade_user_computer as upgrade_docker_user_computer,
)
from .sessions import SessionStatus, is_daemon_backed

logger = logging.getLogger(__name__)

_SANDBOX_SEMVER_RE = __import__("re").compile(r"^v?(\d+)\.(\d+)\.(\d+)$")


def _parse_version(tag: str | None) -> tuple[int, int, int] | None:
    if tag is None:
        return None
    m = _SANDBOX_SEMVER_RE.match(tag)
    return tuple(int(p) for p in m.groups()) if m else None


def _version_str(v: tuple[int, int, int]) -> str:
    return f"v{v[0]}.{v[1]}.{v[2]}"


def _image_tag_from_reference(image: str | None) -> str | None:
    if not image:
        return None
    tail = image.rsplit("/", 1)[-1]
    return tail.rsplit(":", 1)[-1] if ":" in tail else None


def _image_repository_from_reference(image: str | None) -> str | None:
    if not image:
        return None
    tail = image.rsplit("/", 1)[-1]
    return image.rsplit(":", 1)[0] if ":" in tail else image


class EngineComputerMixin:
    async def _validate_persistent_user_home_mount(
        self,
        user_id: str,
        user_home: Path,
    ) -> None:
        provider = self._build_user_sandbox_provider(
            user_id,
            root=user_home,
            user_home=user_home,
        )
        try:
            await provider.validate_persistent_home_mount()
        finally:
            await provider.disconnect()

    async def cleanup_legacy_sandbox_containers(self) -> int:
        return await DockerSandboxProvider.cleanup_legacy_containers()

    async def reap_sandbox_orphans(
        self,
        *,
        on_reap: Callable[[str], int | None | Awaitable[int | None]] | None = None,
    ) -> None:
        cfg = build_sandbox_config(self._config, limits=self._sandbox_limits)
        try:
            await DockerSandboxProvider.reap_orphans(
                timeout_sec=cfg.session_cleanup_timeout_sec,
                grace_period_sec=cfg.orphan_grace_period_sec,
                on_reap=on_reap,
            )
        except Exception:
            logger.warning("orphan reap 失败 (non-fatal)", exc_info=True)

    async def reset_user_computer(self, user_id: str) -> ResetResult:
        user_home = await self.ensure_user_home_async(user_id)
        for session in self._session_manager.index.list_active_persistent(user_id):
            self.stop(session.id)
            await self._execution_runtime.drop_session_async(session.id)
            self._session_manager.index.update_status(session.id, SessionStatus.INTERRUPTED)
        import docker

        client = docker.from_env()
        try:
            result = await reset_docker_user_computer(user_id, client)
        finally:
            await asyncio.to_thread(client.close)
        if result.success:
            try:
                self._session_manager.purge_persistent_user_workspace(user_id)
                user_home.mkdir(parents=True, exist_ok=True)
            except OSError as exc:
                return ResetResult(
                    success=False,
                    removed_containers=result.removed_containers,
                    removed_volume=result.removed_volume,
                    cleared_memo=result.cleared_memo,
                    error_msg=f"Failed to remove persistent workspace dir for {user_id}: {exc}",
                )
        return result

    async def restart_user_sandbox(self, user_id: str) -> RestartResult:
        """Restart only the user's persistent sandbox and preserve its home volume."""
        user_home = await self.ensure_user_home_async(user_id)
        import docker

        cfg = build_sandbox_config(self._config, limits=self._sandbox_limits)
        client = docker.from_env()
        try:
            lifecycle_lock = persistent_container_lock(user_id)
            async with lifecycle_lock:
                try:
                    current_image = read_persistent_container_image(user_id, client)
                except Exception as exc:
                    return RestartResult(
                        success=False,
                        error_msg=f"无法读取持久沙盒镜像: {exc}",
                    )
                target_image = current_image or cfg.image
                configured_version = _parse_version(_image_tag_from_reference(cfg.image))
                current_version = _parse_version(_image_tag_from_reference(current_image))
                configured_repository = _image_repository_from_reference(cfg.image)
                current_repository = _image_repository_from_reference(current_image)
                if (
                    current_image is not None
                    and (
                        current_repository != configured_repository
                        or (
                            configured_version is not None
                            and (current_version is None or current_version < configured_version)
                        )
                    )
                ):
                    # A repository change or pinned configured semver is itself an
                    # upgrade target. The local-image scanner intentionally only
                    # returns tags newer than the configured tag, so handle this
                    # candidate explicitly.
                    target_image = cfg.image
                newest = resolve_newest_local_sandbox_image(client, cfg.image)
                if newest is not None:
                    if (
                        current_repository != configured_repository
                        or current_version is None
                        or newest[1] > current_version
                    ):
                        target_image = newest[0]
                recreate = current_image is None or target_image != current_image
                await self._validate_persistent_user_home_mount(user_id, user_home)

                runtime_index = getattr(self, "_session_runtime_index", None)
                for session in self._session_manager.index.list_active_persistent(user_id):
                    binding = runtime_index.get(session.id) if runtime_index is not None else None
                    if binding is not None and is_daemon_backed(binding.runtime_type):
                        continue
                    self.stop(session.id)
                    await self._execution_runtime.drop_session_async(session.id)
                    self._session_manager.index.update_status(session.id, SessionStatus.INTERRUPTED)

                result = await restart_docker_user_computer(
                    user_id,
                    client,
                    recreate=recreate,
                    lock=lifecycle_lock,
                )
                if not result.success:
                    return result

            # _ensure_container acquires the same lifecycle lock. Run it after
            # releasing the outer lock so it can perform the serialized create
            # or reuse operation without a non-reentrant-lock deadlock.
            provider = self._build_user_sandbox_provider(
                user_id,
                root=user_home,
                user_home=user_home,
                image=target_image,
            )
            try:
                await provider._ensure_container("default")
            finally:
                await provider.disconnect()
            return result
        finally:
            await asyncio.to_thread(client.close)

    async def upgrade_user_computer(self, user_id: str) -> UpgradeResult:
        import docker
        import docker.errors

        cfg = build_sandbox_config(self._config, limits=self._sandbox_limits)
        client = docker.from_env()
        try:
            target = resolve_newest_local_sandbox_image(client, cfg.image)
            if target is None:
                return UpgradeResult(success=False, error_msg="无可升级的版本")
            target_version = _version_str(target[1])
            try:
                current_semver = _parse_version(read_persistent_container_version(user_id, client))
            except docker.errors.NotFound:
                current_semver = None
            if current_semver is not None and current_semver >= target[1]:
                return UpgradeResult(success=False, error_msg="已是最新版本")
            user_home = await self.ensure_user_home_async(user_id)
            lifecycle_lock = persistent_container_lock(user_id)
            async with lifecycle_lock:
                await self._validate_persistent_user_home_mount(user_id, user_home)
                for session in self._session_manager.index.list_active_persistent(user_id):
                    self.stop(session.id)
                    await self._execution_runtime.drop_session_async(session.id)
                    self._session_manager.index.update_status(
                        session.id, SessionStatus.INTERRUPTED
                    )
                return await upgrade_docker_user_computer(
                    user_id, client, target_version
                )
        finally:
            await asyncio.to_thread(client.close)

    async def get_computer_upgrade_status(self, user_id: str) -> dict[str, Any]:
        cfg = build_sandbox_config(self._config, limits=self._sandbox_limits)
        import docker
        import docker.errors

        client = docker.from_env()
        try:
            try:
                current_version = read_persistent_container_version(user_id, client)
            except docker.errors.NotFound:
                return {
                    "upgrade_available": False,
                    "reason": "no_container",
                    "current_version": None,
                    "target_version": None,
                }
            target = resolve_newest_local_sandbox_image(client, cfg.image)
            if target is None:
                return {
                    "upgrade_available": False,
                    "reason": "no_target",
                    "current_version": current_version,
                    "target_version": None,
                }
            target_version = _version_str(target[1])
            if current_version == "latest":
                return {
                    "upgrade_available": True,
                    "reason": "current_latest",
                    "current_version": current_version,
                    "target_version": target_version,
                }
            current_semver = _parse_version(current_version)
            if current_semver is not None and current_semver >= target[1]:
                return {
                    "upgrade_available": False,
                    "reason": "up_to_date",
                    "current_version": current_version,
                    "target_version": target_version,
                }
            return {
                "upgrade_available": True,
                "reason": "upgrade_available",
                "current_version": current_version,
                "target_version": target_version,
            }
        finally:
            await asyncio.to_thread(client.close)

    async def list_sandbox_session_ids(self) -> set[str]:
        return await DockerSandboxProvider.list_alive_session_ids()
