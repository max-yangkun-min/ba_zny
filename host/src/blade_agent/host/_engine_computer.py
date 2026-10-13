"""Computer lifecycle mixin: reset / upgrade / status / orphan reap."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, AsyncIterator

from ._engine_helpers import build_sandbox_config
from .sandbox import DockerSandboxProvider
from .sandbox._docker_client import get_process_docker_client
from .sandbox._docker_persistent import read_persistent_home_mount_mode
from .sandbox._docker_threads import docker_to_thread
from .sandbox.port_lifecycle_lock import user_port_lifecycle_lock
from ._async_io import run_async_cancellation_safe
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
from .sessions import is_daemon_backed
from .sandbox.runner_history_guard import idle_user_histories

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
    @asynccontextmanager
    async def _home_mount_reset_guard(self, user_id: str) -> AsyncIterator[None]:
        guard = self._home_mount_guard(user_id)
        entering = asyncio.create_task(asyncio.to_thread(guard.__enter__))
        try:
            await asyncio.shield(entering)
        except asyncio.CancelledError:
            # to_thread keeps waiting after cancellation; release its eventual lock.
            await entering
            await asyncio.to_thread(guard.__exit__, None, None, None)
            raise
        try:
            yield
        finally:
            await asyncio.to_thread(guard.__exit__, None, None, None)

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

    def _user_session_history_paths(self, user_id: str) -> list[tuple[str, Path]]:
        return [(session.id, self._session_manager.history_dir(session.id) / "session.jsonl")
                for session in self._session_manager.index.list_all(user_id=user_id)]

    def _sandbox_sessions_for_user(self, user_id: str) -> list[Any]:
        runtime_index = getattr(self, "_session_runtime_index", None)
        sessions = self._session_manager.index.list_all(user_id=user_id)
        return [session for session in sessions
                if not ((binding := runtime_index.get(session.id) if runtime_index is not None else None)
                        and is_daemon_backed(binding.runtime_type))]

    async def _stop_sandbox_sessions(self, user_id: str) -> None:
        # Explicit computer actions request a directed runner stop. The actual
        # history lock below, not a local status flag, proves it has completed.
        for session in await asyncio.to_thread(self._sandbox_sessions_for_user, user_id):
            await self.stop(session.id)

    async def _drop_idle_sandbox_sessions(self, user_id: str) -> None:
        async def drop() -> None:
            for session in await asyncio.to_thread(self._sandbox_sessions_for_user, user_id):
                await self._execution_runtime.drop_session_async(session.id)
        await run_async_cancellation_safe(drop())

    async def cleanup_legacy_sandbox_containers(self) -> int:
        return await DockerSandboxProvider.cleanup_legacy_containers(
            port_lock_root=self._workspace, history_paths_for_user=self._user_session_history_paths,
        )

    async def reap_sandbox_orphans(
        self,
        *,
        on_reap: Callable[[str], int | None | Awaitable[int | None]] | None = None,
        release_port_block: Callable[[str], int] | None = None,
    ) -> None:
        cfg = build_sandbox_config(self._config, limits=self._sandbox_limits)
        try:
            await DockerSandboxProvider.reap_orphans(
                timeout_sec=cfg.session_cleanup_timeout_sec,
                grace_period_sec=cfg.orphan_grace_period_sec,
                on_reap=on_reap,
                configured_image=cfg.image,
                port_lock_root=self._workspace,
                release_port_block=release_port_block,
                history_paths_for_user=self._user_session_history_paths,
            )
        except Exception:
            logger.warning("orphan reap 失败 (non-fatal)", exc_info=True)

    async def reset_user_computer(
        self,
        user_id: str,
        *,
        release_port_block: Callable[[str], int] | None = None,
    ) -> ResetResult:
        user_home = await self.ensure_user_home_async(user_id)
        await self._stop_sandbox_sessions(user_id)

        client = await docker_to_thread(get_process_docker_client)
        async with (persistent_container_lock(user_id), user_port_lifecycle_lock(self._workspace, user_id),
                    idle_user_histories(user_id, self._user_session_history_paths) as idle):
            if not idle:
                return ResetResult(success=False, error_msg="会话仍在停止，请稍后重试")
            await self._drop_idle_sandbox_sessions(user_id)
            async with self._home_mount_reset_guard(user_id):
                async def reset_and_release() -> ResetResult:
                    result = await reset_docker_user_computer(user_id, client)
                    if result.success:
                        try:
                            await asyncio.to_thread(
                                self._home_volume_marker(user_id).unlink, missing_ok=True
                            )
                            await asyncio.to_thread(self._session_manager.purge_persistent_user_workspace, user_id)
                            await asyncio.to_thread(user_home.mkdir, parents=True, exist_ok=True)
                        except OSError as exc:
                            return ResetResult(
                                success=False,
                                removed_containers=result.removed_containers,
                                removed_volume=result.removed_volume,
                                cleared_memo=result.cleared_memo,
                                error_msg=f"Failed to remove persistent workspace dir for {user_id}: {exc}",
                            )
                        if release_port_block is not None:
                            await asyncio.to_thread(release_port_block, user_id)
                    return result

                return await run_async_cancellation_safe(reset_and_release())

    async def _delete_anonymous_computer_owned(self, user_id: str) -> None:
        """The caller owns this session's Go history writer; never reacquire it."""
        client = await docker_to_thread(get_process_docker_client)
        async with (persistent_container_lock(user_id), user_port_lifecycle_lock(self._workspace, user_id),
                    self._home_mount_reset_guard(user_id)):
            result = await reset_docker_user_computer(user_id, client)
            if not result.success:
                raise RuntimeError(result.error_msg or "匿名会话清理未完成，请稍后重试")
            await asyncio.to_thread(self._home_volume_marker(user_id).unlink, missing_ok=True)
            await asyncio.to_thread(self._session_manager.purge_persistent_user_workspace, user_id)
            releaser = getattr(self, "_sandbox_port_releaser", None)
            if releaser is not None:
                await asyncio.to_thread(releaser, user_id)

    async def restart_user_sandbox(self, user_id: str) -> RestartResult:
        """Restart only the user's persistent sandbox and preserve its home volume."""
        user_home = await self.ensure_user_home_async(user_id)

        cfg = build_sandbox_config(self._config, limits=self._sandbox_limits)
        client = await docker_to_thread(get_process_docker_client)
        lifecycle_lock = persistent_container_lock(user_id)
        await self._stop_sandbox_sessions(user_id)
        async with (lifecycle_lock, user_port_lifecycle_lock(self._workspace, user_id),
                    idle_user_histories(user_id, self._user_session_history_paths) as idle):
            if not idle:
                return RestartResult(success=False, error_msg="会话仍在停止，请稍后重试")
            try:
                current_image = await docker_to_thread(
                    read_persistent_container_image, user_id, client
                )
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
            newest = await docker_to_thread(
                resolve_newest_local_sandbox_image, client, cfg.image
            )
            if newest is not None:
                if (
                    current_repository != configured_repository
                    or current_version is None
                    or newest[1] > current_version
                ):
                    target_image = newest[0]
            recreate = current_image is None or target_image != current_image
            await self._validate_persistent_user_home_mount(user_id, user_home)

            await self._drop_idle_sandbox_sessions(user_id)

            result = await run_async_cancellation_safe(restart_docker_user_computer(
                user_id, client, recreate=recreate, lock=lifecycle_lock,
            ))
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

    async def upgrade_user_computer(self, user_id: str) -> UpgradeResult:
        import docker.errors

        cfg = build_sandbox_config(self._config, limits=self._sandbox_limits)
        client = await docker_to_thread(get_process_docker_client)
        target = await docker_to_thread(
            resolve_newest_local_sandbox_image, client, cfg.image
        )
        if target is None:
            return UpgradeResult(success=False, error_msg="无可升级的版本")
        target_version = _version_str(target[1])
        try:
            current_version = await docker_to_thread(
                read_persistent_container_version, user_id, client, None
            )
        except docker.errors.NotFound:
            current_version = None
        if current_version is None:
            return UpgradeResult(success=False, error_msg="没有可升级的持久沙盒")
        current_semver = _parse_version(current_version)
        if current_semver is not None and current_semver >= target[1]:
            return UpgradeResult(success=False, error_msg="已是最新版本")
        user_home = await self.ensure_user_home_async(user_id)
        lifecycle_lock = persistent_container_lock(user_id)
        await self._stop_sandbox_sessions(user_id)
        async with (lifecycle_lock, user_port_lifecycle_lock(self._workspace, user_id),
                    idle_user_histories(user_id, self._user_session_history_paths) as idle):
            if not idle:
                return UpgradeResult(success=False, error_msg="会话仍在停止，请稍后重试")
            home_mount_mode = await read_persistent_home_mount_mode(user_id, client)
            if home_mount_mode == "volume":
                if self._session_manager.user_home_for_user(user_id) is not None:
                    raise RuntimeError("持久沙盒 HOME 使用用户卷，与 Blade OS 用户目录不一致")
                await asyncio.to_thread(self._preserve_home_volume, user_id)
            elif home_mount_mode == "bind" and self._uses_home_volume(user_id):
                raise RuntimeError("持久沙盒 HOME 挂载方式与已保存的用户卷记录不一致")
            await self._validate_persistent_user_home_mount(user_id, user_home)
            await self._drop_idle_sandbox_sessions(user_id)
            return await run_async_cancellation_safe(upgrade_docker_user_computer(
                user_id, client, target_version, lock=lifecycle_lock,
            ))

    async def get_computer_upgrade_status(self, user_id: str) -> dict[str, Any]:
        cfg = build_sandbox_config(self._config, limits=self._sandbox_limits)
        import docker.errors

        client = await docker_to_thread(get_process_docker_client)
        try:
            current_version = await docker_to_thread(
                read_persistent_container_version, user_id, client, None
            )
        except docker.errors.NotFound:
            return {
                "upgrade_available": False,
                "reason": "no_container",
                "current_version": None,
                "target_version": None,
            }
        if current_version is None:
            return {
                "upgrade_available": False,
                "reason": "no_container",
                "current_version": None,
                "target_version": None,
            }
        target = await docker_to_thread(
            resolve_newest_local_sandbox_image, client, cfg.image
        )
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
