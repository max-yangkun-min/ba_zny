"""Stable App Dev service port leases."""

from __future__ import annotations

from collections.abc import Sequence
from datetime import datetime, timedelta, timezone

import sqlalchemy as sa

from .. import db
from ..db_models import AgentBoardProject as AgentBoardProjectRow
from ..db_models import AppDevPortLeaseRow
from ._port_ownership import PortObservation, PortScope
from .models import AppDevPortLease

_LEASE_COLUMNS = (
    AppDevPortLeaseRow.id,
    AppDevPortLeaseRow.host_id,
    AppDevPortLeaseRow.scope_kind,
    AppDevPortLeaseRow.scope_id,
    AppDevPortLeaseRow.runtime_user_id,
    AppDevPortLeaseRow.host_port,
    AppDevPortLeaseRow.preview_path,
    AppDevPortLeaseRow.acquired_at,
    AppDevPortLeaseRow.created_at,
    AppDevPortLeaseRow.updated_at,
    AppDevPortLeaseRow.last_active_at,
    AppDevPortLeaseRow.last_command,
)
# 刚申请到端口的服务需要时间安装依赖和启动，这段时间内不判定它为停止。
PORT_LEASE_RECLAIM_GRACE_SECONDS = 60
# 服务停止多久之后归还端口。要能容忍开发过程中的重启和构建间隔，
# 否则智能体每次重启服务都会换端口，这个功能就失去意义了。
PORT_LEASE_IDLE_RECLAIM_SECONDS = 30 * 60


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _elapsed_at_least(timestamp: str, now: datetime, seconds: int) -> bool:
    try:
        moment = datetime.fromisoformat(timestamp)
    except ValueError:
        return False
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return moment <= now - timedelta(seconds=seconds)


def _last_seen_at(row) -> str:  # noqa: ANN001
    """最近一次确认它还活着的时间：观测到监听算，没观测过就退回申请时间。"""
    return str(row.last_active_at or row.acquired_at)


def _lease_is_past_startup_grace(row, now: datetime) -> bool:  # noqa: ANN001
    return _elapsed_at_least(
        str(row.acquired_at), now, PORT_LEASE_RECLAIM_GRACE_SECONDS
    ) and _elapsed_at_least(
        _last_seen_at(row), now, PORT_LEASE_RECLAIM_GRACE_SECONDS
    )


def _lease_is_idle_long_enough(row, now: datetime) -> bool:  # noqa: ANN001
    if not _elapsed_at_least(
        str(row.acquired_at), now, PORT_LEASE_RECLAIM_GRACE_SECONDS
    ):
        return False
    return _elapsed_at_least(_last_seen_at(row), now, PORT_LEASE_IDLE_RECLAIM_SECONDS)


def _row_to_lease(row) -> AppDevPortLease:  # noqa: ANN001
    """按列名读，这样增删列不会让位置索引错位。ORM 行和查询行都能用。"""
    return AppDevPortLease(
        id=int(row.id),
        host_id=str(row.host_id),
        scope_kind=str(row.scope_kind),
        scope_id=str(row.scope_id),
        runtime_user_id=str(row.runtime_user_id),
        host_port=int(row.host_port),
        preview_path=(
            str(row.preview_path) if row.preview_path is not None else None
        ),
        acquired_at=str(row.acquired_at),
        created_at=str(row.created_at),
        updated_at=str(row.updated_at),
        last_active_at=(
            str(row.last_active_at) if row.last_active_at is not None else None
        ),
        last_command=(
            str(row.last_command) if row.last_command is not None else None
        ),
    )


def _scope_still_exists(session, scope: PortScope) -> bool:  # noqa: ANN001
    """项目可能在这次请求进行中被删掉；会话归属由会话删除逻辑自己清理。"""
    if scope.kind != "project":
        return True
    try:
        project_id = int(scope.id)
    except (TypeError, ValueError):
        return False
    return (
        session.execute(
            sa.select(AgentBoardProjectRow.id).where(
                AgentBoardProjectRow.id == project_id
            )
        ).first()
        is not None
    )


def _lock_port_allocation(session) -> None:  # noqa: ANN001
    if db.is_postgresql(session):
        session.execute(
            sa.text("SELECT pg_advisory_xact_lock(:key)"),
            {"key": db.PG_VIBE_PORT_LOCK_KEY},
        )


class PortLeaseExhaustedError(RuntimeError):
    """No safe port remains in the user's assigned block."""


class PortLeaseStoreMixin:
    """Methods mixed into :class:`AgentBoardStore`."""

    def list_port_leases(
        self,
        *,
        host_id: str,
        runtime_user_id: str,
    ) -> list[AppDevPortLease]:
        with self._sessionmaker() as session:
            rows = session.execute(
                sa.select(*_LEASE_COLUMNS)
                .where(
                    AppDevPortLeaseRow.host_id == host_id,
                    AppDevPortLeaseRow.runtime_user_id == runtime_user_id,
                )
                .order_by(AppDevPortLeaseRow.host_port)
            ).all()
        return [_row_to_lease(row) for row in rows]

    def list_scope_port_leases(
        self,
        *,
        host_id: str,
        scope_kind: str,
        scope_id: str,
        runtime_user_id: str,
    ) -> list[AppDevPortLease]:
        with self._sessionmaker() as session:
            rows = session.execute(
                sa.select(*_LEASE_COLUMNS)
                .where(
                    AppDevPortLeaseRow.host_id == host_id,
                    AppDevPortLeaseRow.scope_kind == scope_kind,
                    AppDevPortLeaseRow.scope_id == scope_id,
                    AppDevPortLeaseRow.runtime_user_id == runtime_user_id,
                )
                .order_by(AppDevPortLeaseRow.host_port)
            ).all()
        return [_row_to_lease(row) for row in rows]

    def sync_port_observations(
        self,
        *,
        host_id: str,
        runtime_user_id: str,
        managed_ports: set[int],
        observations: Sequence[PortObservation],
    ) -> None:
        """Write back what the sandbox says about each listening port.

        对每个还在监听的端口记下它在跑什么、什么时候还活着；观测到的归属与记录不
        一致时以观测为准——沙盒是真相，记录只是缓存。工作目录落不到任何应用时
        （``scope`` 为 None）保留原有归属，只更新运行信息。

        观测到一个还没有归属的端口，且它的工作目录落在某个应用里，就直接建立归属
        ——不需要智能体先来申请。这样智能体自己起的服务也能被认领。

        ``managed_ports`` 是这个用户的端口块。沙盒里还有平台自己的服务在监听
        （例如 browserd），不在端口块里的一律不碰。
        """
        if not observations:
            return
        now = _now_iso()
        by_port = {
            int(item.port): item
            for item in observations
            if int(item.port) in managed_ports
        }
        if not by_port:
            return
        with self._lock, self._sessionmaker() as session:
            _lock_port_allocation(session)
            rows = (
                session.execute(
                    sa.select(AppDevPortLeaseRow).where(
                        AppDevPortLeaseRow.host_id == host_id,
                        AppDevPortLeaseRow.runtime_user_id == runtime_user_id,
                        AppDevPortLeaseRow.host_port.in_(sorted(by_port)),
                    )
                )
                .scalars()
                .all()
            )
            seen: set[int] = set()
            for row in rows:
                observed = by_port[int(row.host_port)]
                seen.add(int(row.host_port))
                # 端口确实有人在监听，不该被回收——不管监听的是不是它自己的进程。
                row.last_active_at = now
                row.updated_at = now
                scope = observed.scope
                if scope is None:
                    # 工作目录落不到任何应用，无法确认这个进程是不是这个应用起的，
                    # 所以不把命令行记到它头上。
                    continue
                if (str(row.scope_kind), str(row.scope_id)) != (scope.kind, scope.id):
                    row.scope_kind = scope.kind
                    row.scope_id = scope.id
                    # 预览是上一个主人登记的，跟着端口交给新主人就会泄露它的地址。
                    row.preview_path = None
                if observed.command:
                    row.last_command = observed.command

            for port, observed in sorted(by_port.items()):
                if port in seen or observed.scope is None:
                    continue
                if not _scope_still_exists(session, observed.scope):
                    # 候选应用是在这次请求开始时读出来的，中途可能已经被删除。
                    # 给一个不存在的应用建归属，这个端口就再也回收不掉了。
                    continue
                session.add(
                    AppDevPortLeaseRow(
                        host_id=host_id,
                        scope_kind=observed.scope.kind,
                        scope_id=observed.scope.id,
                        runtime_user_id=runtime_user_id,
                        host_port=port,
                        preview_path=None,
                        acquired_at=now,
                        last_active_at=now,
                        last_command=observed.command or None,
                        created_at=now,
                        updated_at=now,
                    )
                )
            session.commit()

    def reclaim_idle_port_leases(
        self,
        *,
        host_id: str,
        runtime_user_id: str,
        listening_ports: set[int],
        keep_scope: tuple[str, str] | None = None,
    ) -> list[AppDevPortLease]:
        """Return ports whose service has been stopped long enough to give up.

        Callers must pass a listener snapshot taken from the user's sandbox,
        and must have called :meth:`sync_port_observations` with that same
        snapshot first, so a running service is never judged as stopped.

        ``keep_scope`` 保护一个应用自己的租约。清扫发生在申请端口的时候，如果
        顺手把自己停着的服务也收了，重新申请就可能换到别的端口——而这个功能
        存在的意义正是同一个服务始终拿同一个端口。别的应用来申请时照收不误。
        """
        now_time = datetime.now(timezone.utc)
        reclaimed: list[AppDevPortLease] = []
        with self._lock, self._sessionmaker() as session:
            _lock_port_allocation(session)
            rows = (
                session.execute(
                    sa.select(AppDevPortLeaseRow).where(
                        AppDevPortLeaseRow.host_id == host_id,
                        AppDevPortLeaseRow.runtime_user_id == runtime_user_id,
                    )
                )
                .scalars()
                .all()
            )
            for row in rows:
                if keep_scope is not None and (
                    str(row.scope_kind),
                    str(row.scope_id),
                ) == keep_scope:
                    continue
                if int(row.host_port) in listening_ports:
                    continue
                if not _lease_is_idle_long_enough(row, now_time):
                    continue
                reclaimed.append(_row_to_lease(row))
                session.delete(row)
            session.commit()
        return reclaimed

    def acquire_port_lease(
        self,
        *,
        host_id: str,
        scope_kind: str,
        scope_id: str,
        runtime_user_id: str,
        candidate_ports: list[int],
        listening_ports: set[int],
    ) -> AppDevPortLease:
        """Hand out one more port to this app.

        每次都发新端口，不做"复用上次那个"的幂等。曾经试过把「还没跑过服务的
        端口」再发一次，但平台只在智能体调端口接口的那一瞬间才观测沙盒，所以
        「还没跑过服务」的真实含义是「平台恰好没在它运行时看过一眼」——服务起了
        又停、或者只是连着申请前后端两个端口，都会拿到同一个端口，两个服务撞在
        一起。要重启已有服务应该直接用它原来的端口，不该走到这里。

        多发的端口有兜底：没启动的端口过了启动保护期就能被别人回收，智能体也可以
        自己归还。
        """
        now_time = datetime.now(timezone.utc)
        now = now_time.isoformat()
        with self._lock, self._sessionmaker() as session:
            _lock_port_allocation(session)
            rows = session.execute(
                sa.select(AppDevPortLeaseRow).where(
                    AppDevPortLeaseRow.host_id == host_id,
                    AppDevPortLeaseRow.runtime_user_id == runtime_user_id,
                )
            ).scalars()
            by_port = {int(row.host_port): row for row in rows}

            ordered_ports = sorted(set(candidate_ports))
            selected_port = next(
                (
                    port
                    for port in ordered_ports
                    if port not in by_port and port not in listening_ports
                ),
                None,
            )
            if selected_port is None:
                # 端口块用完了才动别人的租约，而且挑最久没活动的那个——按端口号
                # 从小到大挑的话，21000 上那个应用会被反复挑中。申请方自己的租约
                # 不在候选里：它要更多端口，不该靠拆自己已有的服务来满足。
                reclaimable = sorted(
                    (
                        (_last_seen_at(lease), port, lease)
                        for port, lease in by_port.items()
                        if port in set(ordered_ports)
                        and port not in listening_ports
                        and (str(lease.scope_kind), str(lease.scope_id))
                        != (scope_kind, str(scope_id))
                        and _lease_is_past_startup_grace(lease, now_time)
                    ),
                    key=lambda item: (item[0], item[1]),
                )
                if reclaimable:
                    _, selected_port, victim = reclaimable[0]
                    session.delete(victim)
                    session.flush()

            if selected_port is None:
                raise PortLeaseExhaustedError("no available port in the assigned block")

            row = AppDevPortLeaseRow(
                host_id=host_id,
                scope_kind=scope_kind,
                scope_id=scope_id,
                runtime_user_id=runtime_user_id,
                host_port=selected_port,
                preview_path=None,
                acquired_at=now,
                created_at=now,
                updated_at=now,
            )
            session.add(row)
            session.flush()
            result = session.execute(
                sa.select(*_LEASE_COLUMNS).where(AppDevPortLeaseRow.id == row.id)
            ).one()
            session.commit()
        return _row_to_lease(result)

    def release_port_lease(
        self,
        *,
        host_id: str,
        scope_kind: str,
        scope_id: str,
        runtime_user_id: str,
        host_port: int,
    ) -> AppDevPortLease | None:
        """Give one port back. Returns None when this app does not hold it."""
        with self._lock, self._sessionmaker() as session:
            _lock_port_allocation(session)
            row = session.execute(
                sa.select(AppDevPortLeaseRow).where(
                    AppDevPortLeaseRow.host_id == host_id,
                    AppDevPortLeaseRow.scope_kind == scope_kind,
                    AppDevPortLeaseRow.scope_id == scope_id,
                    AppDevPortLeaseRow.runtime_user_id == runtime_user_id,
                    AppDevPortLeaseRow.host_port == host_port,
                )
            ).scalar_one_or_none()
            if row is None:
                return None
            released = _row_to_lease(row)
            session.delete(row)
            session.commit()
        return released

    def register_port_preview(
        self,
        *,
        host_id: str,
        scope_kind: str,
        scope_id: str,
        runtime_user_id: str,
        host_port: int,
        preview_path: str,
    ) -> AppDevPortLease | None:
        now = _now_iso()
        with self._lock, self._sessionmaker() as session:
            row = session.execute(
                sa.select(AppDevPortLeaseRow).where(
                    AppDevPortLeaseRow.host_id == host_id,
                    AppDevPortLeaseRow.scope_kind == scope_kind,
                    AppDevPortLeaseRow.scope_id == scope_id,
                    AppDevPortLeaseRow.runtime_user_id == runtime_user_id,
                    AppDevPortLeaseRow.host_port == host_port,
                )
            ).scalar_one_or_none()
            if row is None:
                return None
            row.preview_path = preview_path
            row.updated_at = now
            session.flush()
            result = session.execute(
                sa.select(*_LEASE_COLUMNS).where(AppDevPortLeaseRow.id == row.id)
            ).one()
            session.commit()
        return _row_to_lease(result)

    def get_registered_preview_lease(
        self,
        *,
        host_id: str,
        scope_kind: str,
        scope_id: str,
        runtime_user_id: str,
    ) -> AppDevPortLease | None:
        with self._sessionmaker() as session:
            row = session.execute(
                sa.select(*_LEASE_COLUMNS)
                .where(
                    AppDevPortLeaseRow.host_id == host_id,
                    AppDevPortLeaseRow.scope_kind == scope_kind,
                    AppDevPortLeaseRow.scope_id == scope_id,
                    AppDevPortLeaseRow.runtime_user_id == runtime_user_id,
                    AppDevPortLeaseRow.preview_path.is_not(None),
                )
                .order_by(AppDevPortLeaseRow.updated_at.desc())
                .limit(1)
            ).first()
        return _row_to_lease(row) if row else None

    def transfer_session_port_leases_to_project(
        self,
        *,
        host_id: str,
        session_id: str,
        project_id: int,
        runtime_user_id: str,
    ) -> None:
        with self._lock, self._sessionmaker() as session:
            _lock_port_allocation(session)
            session.execute(
                sa.update(AppDevPortLeaseRow)
                .where(
                    AppDevPortLeaseRow.host_id == host_id,
                    AppDevPortLeaseRow.scope_kind == "session",
                    AppDevPortLeaseRow.scope_id == session_id,
                    AppDevPortLeaseRow.runtime_user_id == runtime_user_id,
                )
                .values(
                    scope_kind="project",
                    scope_id=str(project_id),
                    updated_at=_now_iso(),
                )
            )
            session.commit()

    def delete_session_port_leases(
        self,
        *,
        host_id: str,
        session_id: str,
        runtime_user_id: str,
    ) -> None:
        with self._lock, self._sessionmaker() as session:
            session.execute(
                sa.delete(AppDevPortLeaseRow).where(
                    AppDevPortLeaseRow.host_id == host_id,
                    AppDevPortLeaseRow.scope_kind == "session",
                    AppDevPortLeaseRow.scope_id == session_id,
                    AppDevPortLeaseRow.runtime_user_id == runtime_user_id,
                )
            )
            session.commit()

    def delete_port_lease(
        self,
        *,
        host_id: str,
        lease_id: int,
        runtime_user_id: str,
    ) -> None:
        with self._lock, self._sessionmaker() as session:
            session.execute(
                sa.delete(AppDevPortLeaseRow).where(
                    AppDevPortLeaseRow.id == lease_id,
                    AppDevPortLeaseRow.host_id == host_id,
                    AppDevPortLeaseRow.runtime_user_id == runtime_user_id,
                )
            )
            session.commit()
