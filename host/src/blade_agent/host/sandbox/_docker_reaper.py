"""Docker sandbox orphan reaping."""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Awaitable, Callable
from pathlib import Path
from datetime import datetime, timezone

from ._docker_client import get_process_docker_client
from ._docker_threads import docker_to_thread, sandbox_support_to_thread
from ._docker_persistent import (
    LABEL_PERSISTENT,
    LABEL_USER_ID,
    _persistent_container_locks,
    _persistent_lock_key,
    _build_persistent_container_name,
)
from .docker_bg import read_last_active
from .._async_io import run_async_cancellation_safe
from ._docker_upgrade import local_upgrade_target, upgrade_sleeping_container
from .port_lifecycle_lock import user_port_lifecycle_lock

logger = logging.getLogger(__name__)

LABEL_SESSION = "blade.session_id"
LABEL_TYPE = "blade.sandbox_type"
# Published app containers intentionally reuse blade.session_id for ownership,
# but their lifecycle is managed by DeployManager, not sandbox orphan reaping.
LABEL_DEPLOY = "blade.deploy"
_STOPPED_PERSISTENT_RETENTION_SEC = 24 * 60 * 60


async def list_persistent_user_ids() -> set[str]:
    """Read current Docker owners for port pool reconciliation."""
    client = await docker_to_thread(get_process_docker_client)
    containers = await docker_to_thread(
        client.containers.list,
        filters={"label": f"{LABEL_PERSISTENT}=true"},
        all=True,
    )
    return {
        user_id
        for container in containers
        if (user_id := (container.labels or {}).get(LABEL_USER_ID))
    }


async def has_persistent_user_container(user_id: str, client=None) -> bool:
    """Recheck Docker while holding the user's port lifecycle lock."""
    if client is None:
        client = await docker_to_thread(get_process_docker_client)
    containers = await docker_to_thread(
        client.containers.list,
        filters={"label": f"{LABEL_USER_ID}={user_id}"},
        all=True,
    )
    return any(
        (container.labels or {}).get(LABEL_USER_ID) == user_id
        and (container.labels or {}).get(LABEL_PERSISTENT) == "true"
        for container in containers
    )


async def _remove_expired_container_and_release_ports(
    container,
    user_id: str,
    client,
    release_port_block: Callable[[str], int] | None,
) -> None:
    await docker_to_thread(container.remove)
    if release_port_block is not None and not await has_persistent_user_container(user_id, client):
        await sandbox_support_to_thread(release_port_block, user_id)


def _stopped_past_retention(container, now: float) -> bool:
    """Only Docker's actual stop time can start the retention clock."""
    finished_at = container.attrs.get("State", {}).get("FinishedAt", "")
    if not finished_at:
        return False
    try:
        stopped_at = datetime.fromisoformat(finished_at.replace("Z", "+00:00"))
    except ValueError:
        return False
    if stopped_at.year <= 1:
        return False
    if stopped_at.tzinfo is None:
        stopped_at = stopped_at.replace(tzinfo=timezone.utc)
    return now - stopped_at.timestamp() >= _STOPPED_PERSISTENT_RETENTION_SEC


async def _call_on_reap(
    on_reap: Callable[[str], int | None | Awaitable[int | None]] | None,
    session_id: str,
) -> None:
    if on_reap is None or not session_id or session_id == "?":
        return
    try:
        result = on_reap(session_id)
        if hasattr(result, "__await__"):
            await result
    except Exception:
        logger.warning("orphan 回收后释放 session 资源失败: session=%s", session_id, exc_info=True)


async def reap_orphans(
    *,
    timeout_sec: int = 1800,
    grace_period_sec: int = 300,
    read_last_active_func=read_last_active,
    on_reap: Callable[[str], int | None | Awaitable[int | None]] | None = None,
    configured_image: str | None = None,
    port_lock_root: Path | None = None,
    release_port_block: Callable[[str], int] | None = None,
) -> None:
    """扫描并回收无主 blade 容器。

    判定基于容器心跳文件（_persist_heartbeat 在 ensure / 命令执行时刷新）的
    `last_active` 时间戳：idle > timeout_sec 即视为可回收。

    - 临时容器：直接 `remove(force=True)`
    - 持久容器：空闲后 stop；停止超过 24 小时后删除。
      保留期内本地存在更新镜像时替换休眠容器，保留挂载。
    """
    if release_port_block is not None and port_lock_root is None:
        raise ValueError("port_lock_root is required when releasing port blocks")

    # 进程级共享客户端：每次扫描都 docker.from_env() 会向 daemon 发一次版本协商
    # 请求（实测中位 12.9 ms），而这是周期任务，它整个握手都落在事件循环上。
    # 共享客户端只在进程内首次构造一次，且构造本身也放到 Docker 线程池上。
    # 客户端归进程所有，这里不再 close——连接池由它自己复用。
    try:
        client = await docker_to_thread(get_process_docker_client)
    except Exception as exc:
        logger.warning("orphan 扫描失败: %s", exc)
        return

    try:
        containers = await docker_to_thread(
            client.containers.list,
            filters={"label": LABEL_TYPE},
            all=True,
        )
    except Exception as exc:
        logger.warning("orphan 扫描失败: %s", exc)
        return

    target = None
    if configured_image:
        try:
            target = await docker_to_thread(local_upgrade_target, client, configured_image)
        except Exception:
            logger.warning("本地沙盒升级镜像检查失败，保留现有容器")
    await _reap_containers(
        containers,
        timeout_sec=timeout_sec,
        grace_period_sec=grace_period_sec,
        read_last_active_func=read_last_active_func,
        on_reap=on_reap,
        upgrade_client=client,
        upgrade_target=target,
        port_lock_root=port_lock_root,
        release_port_block=release_port_block,
    )


async def cleanup_legacy_containers() -> int:
    """Remove pre-single-track and old session-scoped persistent containers."""
    client = await docker_to_thread(get_process_docker_client)
    removed = 0
    containers = await docker_to_thread(
        client.containers.list, all=True, filters={"label": LABEL_TYPE}
    )
    for container in containers:
        labels = container.labels or {}
        if labels.get(LABEL_DEPLOY) == "true":
            continue
        user_id = labels.get(LABEL_USER_ID) or ""
        sandbox_type = labels.get(LABEL_TYPE) or "default"
        expected = (
            _build_persistent_container_name(user_id, sandbox_type)
            if user_id and labels.get(LABEL_PERSISTENT) == "true"
            else None
        )
        if expected is not None and container.name == expected:
            continue
        if container.name.startswith("blade-upgrade-"):
            # A concurrent upgrader can publish and wake this candidate
            # after our list snapshot. Never force-delete that live sandbox.
            try:
                await docker_to_thread(container.remove)
                removed += 1
            except Exception:
                logger.debug("跳过正在发布的升级候选容器", exc_info=True)
            continue
        if labels.get(LABEL_PERSISTENT) != "true" and getattr(container, "status", None) == "running":
            # A rolling/multi-instance startup may see a live temporary
            # analytics sandbox owned by another replica. Leave active
            # containers to their owner; orphan reaping handles stale ones.
            continue
        await docker_to_thread(container.remove, force=True)
        removed += 1
    if removed:
        logger.info("removed %d legacy sandbox container(s)", removed)
    return removed


async def _reap_containers(
    containers,
    *,
    timeout_sec: int,
    grace_period_sec: int,
    read_last_active_func,
    on_reap,
    upgrade_client=None,
    upgrade_target=None,
    port_lock_root: Path | None = None,
    release_port_block: Callable[[str], int] | None = None,
) -> None:
    import docker.errors

    now = time.time()
    reaped = 0
    skipped = 0

    for container in containers:
        if container.labels.get(LABEL_DEPLOY) == "true":
            skipped += 1
            continue

        # Sleeping containers use Docker's stop timestamp, not the last activity
        # heartbeat: a sandbox may be stopped only moments after an old heartbeat.
        if (
            container.labels.get(LABEL_PERSISTENT) == "true"
            and container.status in {"created", "exited"}
        ):
            user_id = container.labels.get(LABEL_USER_ID)
            if user_id:
                lock_key = _persistent_lock_key(user_id, container.labels.get(LABEL_TYPE, "default"))
                lock = _persistent_container_locks.setdefault(lock_key, asyncio.Lock())
                try:
                    async with lock:
                        async with user_port_lifecycle_lock(port_lock_root or Path.cwd(), user_id):
                            await docker_to_thread(container.reload)
                            if container.status == "exited" and _stopped_past_retention(container, now):
                                # No force: another worker may have woken the container
                                # after reload. Docker then refuses removal.
                                await run_async_cancellation_safe(
                                    _remove_expired_container_and_release_ports(
                                        container, user_id, upgrade_client, release_port_block
                                    )
                                )
                                reaped += 1
                                logger.info("已删除过期休眠持久容器: id=%s", container.short_id)
                            elif upgrade_target is not None and container.status in {"created", "exited"}:
                                await run_async_cancellation_safe(docker_to_thread(
                                    upgrade_sleeping_container, upgrade_client, container, upgrade_target,
                                ))
                            else:
                                skipped += 1
                except docker.errors.NotFound:
                    skipped += 1
                except Exception:
                    logger.warning("休眠沙盒维护失败: id=%s", container.short_id, exc_info=True)
            continue

        last_active = await read_last_active_func(
            container, grace_period_sec=grace_period_sec,
        )
        if last_active is None:
            skipped += 1
            continue

        idle_sec = now - last_active
        if idle_sec < timeout_sec:
            skipped += 1
            continue

        sid = container.labels.get(LABEL_SESSION, "?")
        stype = container.labels.get(LABEL_TYPE, "?")
        persistent = container.labels.get(LABEL_PERSISTENT) == "true"
        try:
            if persistent:
                user_id = container.labels.get(LABEL_USER_ID) or ""
                if user_id:
                    lock_key = _persistent_lock_key(user_id, stype)
                    lock = _persistent_container_locks.setdefault(lock_key, asyncio.Lock())
                    async with lock:
                        # 拿到锁后重新读取心跳，避免 ensure 在锁外刚刚更新过。
                        try:
                            await docker_to_thread(container.reload)
                        except docker.errors.NotFound:
                            skipped += 1
                            continue
                        last_active = await read_last_active_func(
                            container, grace_period_sec=grace_period_sec,
                        )
                        if last_active is None or now - last_active < timeout_sec:
                            skipped += 1
                            continue
                        if container.status == "running":
                            # 停掉即"休眠"：代理推导端点时看到容器存在但没在跑
                            # 就报 410，不需要额外写标记文件。
                            await docker_to_thread(container.stop, timeout=10)
                            reaped += 1
                            logger.info(
                                "已停止空闲持久容器: id=%s, session=%s, type=%s, idle=%.0fs",
                                container.short_id, sid, stype, now - last_active,
                            )
                            if upgrade_target is not None:
                                await run_async_cancellation_safe(docker_to_thread(
                                    upgrade_sleeping_container, upgrade_client, container, upgrade_target,
                                ))
                        else:
                            skipped += 1
                        continue
                # 缺 user_id 时无法拿锁，保守跳过避免误停。
                skipped += 1
                continue

            # 临时分析沙盒没有持久心跳语义，超出宽限期后直接删除。
            await docker_to_thread(container.remove, force=True)
            reaped += 1
        except Exception as exc:
            logger.warning(
                "回收容器 %s 失败: %s", container.short_id, exc,
            )

    if reaped or skipped:
        logger.info(
            "orphan 扫描完成: 回收 %d 个, 跳过 %d 个",
            reaped, skipped,
        )
