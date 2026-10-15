"""把 builtin 技能一次性铺到 daemon 机器的全局目录。

沙盒靠宿主 bind-mount 让容器里始终有 builtin 技能；daemon 没有这个机制。
本模块在 daemon 连接握手后，按内容指纹去重，把 builtin 技能推到 daemon 的
``<blade_home>/.agents/skills/``，并写一个 ``.provisioned`` 指纹标记文件用于下次去重。

失败只告警、不影响连接：技能推送是可信协作者语义下的能力铺设，不是安全边界。
"""

from __future__ import annotations

import asyncio
import base64
import logging

from blade_agent.host.sandbox.daemon_provider import daemon_native_path

from .deps import get_daemon_registry, get_engine
from .routes._agent_board_runtime_binding import ProjectRuntime, daemon_request
from .routes._daemon_session_assets import DaemonAssetTooLargeError, _sync_directory

logger = logging.getLogger(__name__)

_PROVISION_MARKER = ".provisioned"

# 同一 daemon（断线重连）串行化，避免并发 provisioning 产生半写目录。
_locks: dict[str, asyncio.Lock] = {}


def _lock_for(daemon_id: str) -> asyncio.Lock:
    lock = _locks.get(daemon_id)
    if lock is None:
        lock = asyncio.Lock()
        _locks[daemon_id] = lock
    return lock


async def _read_provisioned_fingerprint(
    runtime: ProjectRuntime, marker_path: str
) -> str | None:
    """读取 daemon 上的指纹标记；不存在或读失败返回 None。"""
    info = await daemon_request(runtime, "path_info", {"path": marker_path})
    if not isinstance(info, dict) or not info.get("exists"):
        return None
    result = await daemon_request(runtime, "read_file", {"path": marker_path})
    if not isinstance(result, dict):
        return None
    encoded = result.get("content_base64")
    if not isinstance(encoded, str):
        return None
    try:
        return base64.b64decode(encoded).decode("utf-8").strip()
    except (ValueError, UnicodeDecodeError):
        return None


async def provision_builtin_skills(daemon_id: str) -> None:
    """把 builtin 技能推到指定 daemon 的全局目录（按内容指纹去重）。"""
    async with _lock_for(daemon_id):
        try:
            registry = get_daemon_registry()
            connection = registry.get(daemon_id)
            if connection is None:
                return
            blade_home = (getattr(connection, "blade_home", None) or "").strip()
            if not blade_home:
                logger.warning(
                    "skip builtin provisioning: daemon %s has no blade_home", daemon_id
                )
                return

            engine = get_engine()
            fingerprint = engine.builtin_skills_fingerprint()
            skills_root = daemon_native_path(blade_home, ".agents", "skills")
            marker_path = daemon_native_path(skills_root, _PROVISION_MARKER)

            runtime = ProjectRuntime(
                runtime_type="daemon",
                home_path=blade_home,
                daemon_id=daemon_id,
            )

            existing = await _read_provisioned_fingerprint(runtime, marker_path)
            if existing == fingerprint:
                return

            # 全量重铺：_sync_directory 会先清空目标目录，再写指纹标记。排除
            # 只在沙盒可用的技能，不把 daemon 用不了的 bundle 推过去。
            await _sync_directory(
                runtime,
                engine.builtin_skills_mount_root,
                skills_root,
                excluded_top_levels=engine.daemon_excluded_builtin_skills,
            )
            await daemon_request(
                runtime,
                "write_file",
                {
                    "path": marker_path,
                    "content_base64": base64.b64encode(
                        fingerprint.encode("utf-8")
                    ).decode("ascii"),
                },
            )
            logger.info(
                "provisioned builtin skills to daemon %s (%s)",
                daemon_id,
                fingerprint[:12],
            )
        except DaemonAssetTooLargeError:
            logger.warning(
                "builtin provisioning skipped oversized asset for daemon %s",
                daemon_id,
                exc_info=True,
            )
        except Exception:
            logger.warning(
                "builtin provisioning failed for daemon %s", daemon_id, exc_info=True
            )
