"""Docker sandbox orphan reaping."""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Awaitable, Callable

from ._docker_persistent import (
    LABEL_PERSISTENT,
    LABEL_USER_ID,
    _persistent_container_locks,
    _persistent_lock_key,
    _build_persistent_container_name,
)
from ._docker_stats import instrument_docker_client
from ._docker_browserd import mark_browserd_dormant
from .docker_bg import read_last_active

logger = logging.getLogger(__name__)

LABEL_SESSION = "blade.session_id"
LABEL_TYPE = "blade.sandbox_type"
# Published app containers intentionally reuse blade.session_id for ownership,
# but their lifecycle is managed by DeployManager, not sandbox orphan reaping.
LABEL_DEPLOY = "blade.deploy"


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
) -> None:
    """扫描并回收无主 blade 容器。

    判定基于容器心跳文件（_persist_heartbeat 在 ensure / 命令执行时刷新）的
    `last_active` 时间戳：idle > timeout_sec 即视为可回收。

    - 临时容器：直接 `remove(force=True)`
    - 持久容器（label blade.persistent=true）：仅 `stop`，保留容器层与
      named volume 供下次唤醒；只有显式 `reset_user_computer()` 才会真正删除
    """
    import docker
    import docker.errors

    try:
        client = instrument_docker_client(docker.from_env())
    except Exception as exc:
        logger.warning("orphan 扫描失败: %s", exc)
        return

    # container 对象内部持有 client.api 连接，必须在整个扫描结束后再关闭 client，
    # 否则底层到 docker.sock 的连接池泄漏，最终耗尽进程 fd（Too many open files）。
    try:
        try:
            containers = await asyncio.to_thread(
                client.containers.list,
                filters={"label": LABEL_TYPE},
                all=True,
            )
        except Exception as exc:
            logger.warning("orphan 扫描失败: %s", exc)
            return

        await _reap_containers(
            containers,
            timeout_sec=timeout_sec,
            grace_period_sec=grace_period_sec,
            read_last_active_func=read_last_active_func,
            on_reap=on_reap,
        )
    finally:
        await asyncio.to_thread(client.close)


async def cleanup_legacy_containers() -> int:
    """Remove pre-single-track and old session-scoped persistent containers."""
    import docker

    client = instrument_docker_client(docker.from_env())
    removed = 0
    try:
        containers = await asyncio.to_thread(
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
            if labels.get(LABEL_PERSISTENT) != "true" and getattr(container, "status", None) == "running":
                # A rolling/multi-instance startup may see a live temporary
                # analytics sandbox owned by another replica. Leave active
                # containers to their owner; orphan reaping handles stale ones.
                continue
            await asyncio.to_thread(container.remove, force=True)
            removed += 1
        if removed:
            logger.info("removed %d legacy sandbox container(s)", removed)
        return removed
    finally:
        await asyncio.to_thread(client.close)


async def _reap_containers(
    containers,
    *,
    timeout_sec: int,
    grace_period_sec: int,
    read_last_active_func,
    on_reap,
) -> None:
    import docker.errors

    now = time.time()
    reaped = 0
    skipped = 0

    for container in containers:
        if container.labels.get(LABEL_DEPLOY) == "true":
            skipped += 1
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
                            await asyncio.to_thread(container.reload)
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
                            await asyncio.to_thread(container.stop, timeout=10)
                            if stype == "default":
                                mark_browserd_dormant(user_id)
                            reaped += 1
                            logger.info(
                                "已停止空闲持久容器: id=%s, session=%s, type=%s, idle=%.0fs",
                                container.short_id, sid, stype, now - last_active,
                            )
                        else:
                            skipped += 1
                        continue
                # 缺 user_id 时无法拿锁，保守跳过避免误停。
                skipped += 1
                continue

            # 临时分析沙盒没有持久心跳语义，超出宽限期后直接删除。
            await asyncio.to_thread(container.remove, force=True)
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
