"""Agent board project store — SQLAlchemy ORM, dual SQLite/PG."""

from __future__ import annotations

import asyncio
import json
import sqlite3
import threading
from collections.abc import Collection
from datetime import datetime, timedelta, timezone
from pathlib import Path

import sqlalchemy as sa
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from .. import db
from ..db_models import AgentBoardProject as AgentBoardProjectRow
from ..db_models import AgentBoardProjectMember as AgentBoardProjectMemberRow
from ..db_models import AgentBoardProjectRuntime as AgentBoardProjectRuntimeRow
from ..db_models import AgentBoardSession as AgentBoardSessionRow
from ..db_models import AgentBoardTask as AgentBoardTaskRow
from ..db_models import AgentBoardTaskRun as AgentBoardTaskRunRow
from ..db_models import AppDevPortLeaseRow
from ..db_models import Base
from ..db_models import SessionRuntimeRow
from ..worker_roles import prepare_once
from ..sessions import is_daemon_backed
from ._agent_config_store import AgentConfigStoreMixin
from ._member_store import MemberStoreMixin
from ._port_lease_store import PortLeaseStoreMixin
from ._project_market_version_store import ProjectMarketVersionStoreMixin
from ._schema import ensure_sqlite_legacy_columns
from ._task_event_store import TaskEventStoreMixin
from ._task_run_store import (
    TASK_COLUMNS as _TASK_COLUMNS,
)
from ._task_run_store import TaskRunStoreMixin, insert_queued_task_run
from .models import (
    AgentBoardProject,
    AgentBoardProjectRuntime,
    AgentBoardSession,
    AgentBoardTask,
    AgentBoardTaskStatus,
)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _project_workspace_key(
    runtime_type: str,
    daemon_id: str | None,
    workspace_path: str,
    owner_session_id: str | None = None,
) -> str:
    """Key behind "one project per workspace directory".

    Task containers are keyed by their owning session instead: they share the
    conversation's workspace on purpose, so the per-directory rule that stops a
    user from creating two factory projects on one folder must not apply.
    """
    if owner_session_id:
        return json.dumps(
            ["session", owner_session_id], ensure_ascii=False, separators=(",", ":")
        )
    scope = f"daemon:{daemon_id or ''}" if is_daemon_backed(runtime_type) else "sandbox"
    return json.dumps([scope, workspace_path], ensure_ascii=False, separators=(",", ":"))


_PROJECT_COLUMNS = (
    AgentBoardProjectRow.id,
    AgentBoardProjectRow.user_id,
    AgentBoardProjectRow.name,
    AgentBoardProjectRow.description,
    AgentBoardProjectRow.workspace_path,
    AgentBoardProjectRow.create_mode,
    AgentBoardProjectRow.status,
    AgentBoardProjectRow.created_at,
    AgentBoardProjectRow.updated_at,
    AgentBoardProjectRow.is_favorite,
    AgentBoardProjectRow.owner_session_id,
)

_SESSION_COLUMNS = (
    AgentBoardSessionRow.id,
    AgentBoardSessionRow.project_id,
    AgentBoardSessionRow.session_id,
    AgentBoardSessionRow.session_type,
    AgentBoardSessionRow.label,
    AgentBoardSessionRow.solution_id,
    AgentBoardSessionRow.biz_role_id,
    AgentBoardSessionRow.created_at,
    AgentBoardSessionRow.board_task_id,
    AgentBoardSessionRow.board_task_origin_session_id,
)

# Project columns but with the per-viewer favorite flag taken from the member
# row instead of the (legacy, per-project) project column.
_PROJECT_COLUMNS_MEMBER_FAV = (
    *_PROJECT_COLUMNS[:9],
    AgentBoardProjectMemberRow.is_favorite,
    *_PROJECT_COLUMNS[10:],
)


def _row_to_project(row) -> AgentBoardProject:  # noqa: ANN001
    return AgentBoardProject(
        id=row[0],
        user_id=row[1],
        name=row[2],
        description=row[3],
        workspace_path=row[4],
        create_mode=row[5],
        status=row[6],
        created_at=row[7],
        updated_at=row[8],
        is_favorite=bool(row[9]),
        owner_session_id=row[10],
    )


def _row_to_session(row) -> AgentBoardSession:  # noqa: ANN001
    return AgentBoardSession(
        id=row[0],
        project_id=row[1],
        session_id=row[2],
        session_type=row[3],
        label=row[4],
        solution_id=row[5],
        biz_role_id=row[6],
        created_at=row[7],
        board_task_id=row[8],
        board_task_origin_session_id=row[9],
    )




def _row_to_task(row) -> AgentBoardTask:  # noqa: ANN001
    return AgentBoardTask(
        id=row[0],
        project_id=row[1],
        title=row[2],
        description=row[3],
        status=AgentBoardTaskStatus.from_db(row[4]),
        assignee_type=row[5],
        assignee_name=row[6],
        agent_config_id=row[7],
        session_id=row[8],
        solution_id=row[9],
        biz_role_id=row[10],
        origin_session_id=row[11],
        execution_json=row[12] or "{}",
        active_run_id=row[13],
        created_at=row[14],
        updated_at=row[15],
        assignee_user_id=row[16],
    )




_UNSET = object()
_DONE_AUTO_ARCHIVE_AFTER = timedelta(days=2)


def _parse_iso_datetime(value: str) -> datetime | None:
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


class AgentBoardStore(
    PortLeaseStoreMixin,
    TaskRunStoreMixin,
    MemberStoreMixin,
    AgentConfigStoreMixin,
    TaskEventStoreMixin,
    ProjectMarketVersionStoreMixin,
):
    """Project store for agent board. Shares the sessions DB (SQLite or PG)."""

    def __init__(self, db_path: Path, conn: sqlite3.Connection | None = None) -> None:
        self._db_path = db_path
        self._lock = threading.RLock()
        # ProjectMarketVersionStoreMixin.market_version_lock 的 SQLite 模式
        # 进程内锁 fallback——只在这个后端本身就是单机单进程时才用得上。
        self._market_version_local_locks: dict[int, asyncio.Lock] = {}
        # PG 模式下 market_version_lock 用的专用 NullPool engine(懒初始化,
        # 缓存复用)——advisory lock 要独占一个连接横跨一次网络请求,不能
        # 借共享应用连接池的配额,见该方法的文档字符串。
        self._market_version_lock_engine: sa.Engine | None = None

        if conn is not None:
            engine = sa.create_engine(
                "sqlite://", creator=lambda: conn, poolclass=StaticPool, future=True
            )
            Base.metadata.create_all(engine, checkfirst=True)
            self._sessionmaker = sessionmaker(
                bind=engine, autoflush=False, expire_on_commit=False, future=True
            )
        else:
            self._sessionmaker = db.get_sessionmaker(db_path)
            if db.is_sqlite(db_path):
                ensure_sqlite_legacy_columns(db_path)
        # These rewrite rows in tables shared by every user, so they are
        # single-point work: with several workers each process ran them at the
        # same time and PostgreSQL deadlocked them against each other, which
        # killed the worker before it could bind its port.
        #
        # The key is the database rather than a path, but the rule from
        # host/worker_roles.py is the same one.
        prepare_once(
            workspace_root=self._db_path.parent,
            key="agent-board-backfills",
            prepare=self._run_startup_backfills,
            fingerprint_of=self._startup_backfill_fingerprint,
        )

    def _run_startup_backfills(self) -> None:
        self._backfill_project_runtime_bindings()
        self._backfill_project_workspace_keys()
        self._backfill_project_owner_members()

    def _startup_backfill_fingerprint(self) -> str:
        """What these backfills still owe the database, as a digest.

        Derived from live rows, not from the marker. A marker left in the
        workspace volume by an earlier container run therefore cannot make a
        worker skip work that is still outstanding: the digest only matches
        once the database actually says there is nothing left. When the
        backfills are done every worker computes the same "0-0-0" and none of
        them waits.
        """
        with self._sessionmaker() as s:
            runtime = s.execute(
                sa.select(sa.func.count())
                .select_from(AgentBoardProjectRow)
                .where(
                    ~sa.exists().where(
                        AgentBoardProjectRuntimeRow.project_id
                        == AgentBoardProjectRow.id
                    )
                )
            ).scalar_one()
            members = s.execute(
                sa.select(sa.func.count())
                .select_from(AgentBoardProjectRow)
                .where(
                    ~sa.exists().where(
                        AgentBoardProjectMemberRow.project_id
                        == AgentBoardProjectRow.id
                    )
                )
            ).scalar_one()
            keys = len(self._outstanding_workspace_key_updates(s))
        return f"{runtime}-{keys}-{members}"

    def _backfill_project_runtime_bindings(self) -> None:
        """Give existing projects one durable binding, then stop inferring at runtime."""
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            missing_ids = s.execute(
                sa.select(AgentBoardProjectRow.id).where(
                    ~sa.exists().where(
                        AgentBoardProjectRuntimeRow.project_id
                        == AgentBoardProjectRow.id
                    )
                )
            ).scalars().all()
            for project_id in missing_ids:
                linked_runtime = s.execute(
                    sa.select(
                        SessionRuntimeRow.runtime_type,
                        SessionRuntimeRow.daemon_id,
                    )
                    .select_from(AgentBoardSessionRow)
                    .join(
                        SessionRuntimeRow,
                        SessionRuntimeRow.session_id == AgentBoardSessionRow.session_id,
                        isouter=True,
                    )
                    .where(AgentBoardSessionRow.project_id == project_id)
                    .order_by(AgentBoardSessionRow.created_at.asc())
                    .limit(1)
                ).first()
                runtime_type = (
                    str(linked_runtime[0])
                    if linked_runtime is not None and linked_runtime[0]
                    else "sandbox"
                )
                daemon_id = (
                    str(linked_runtime[1])
                    if linked_runtime is not None and linked_runtime[1]
                    else None
                )
                s.execute(
                    db.dialect_insert(s)(AgentBoardProjectRuntimeRow)
                    .values(
                        project_id=project_id,
                        runtime_type=runtime_type,
                        daemon_id=daemon_id,
                        bound_at=now,
                    )
                    .on_conflict_do_nothing(index_elements=["project_id"])
                )
            s.commit()

    @staticmethod
    def _outstanding_workspace_key_updates(s: Session) -> list[tuple[int, str]]:
        """Projects whose stored ``workspace_key`` differs from the computed one.

        The backfill and the "is there anything left to do" check share this
        one definition on purpose: two copies of the predicate drift, and the
        way that failure shows up is a worker skipping work the database still
        needs, or waiting for work nobody is doing.

        Recomputing every project unconditionally -- what this used to do --
        meant every worker rewrote every row on every boot. With one worker
        that was merely wasteful; with several it is how they deadlocked,
        because each held rows the next one wanted.
        """
        rows = s.execute(
            sa.select(
                AgentBoardProjectRow.id,
                AgentBoardProjectRow.workspace_path,
                AgentBoardProjectRow.workspace_key,
                AgentBoardProjectRuntimeRow.runtime_type,
                AgentBoardProjectRuntimeRow.daemon_id,
            )
            .join(
                AgentBoardProjectRuntimeRow,
                AgentBoardProjectRuntimeRow.project_id == AgentBoardProjectRow.id,
            )
            .where(AgentBoardProjectRow.owner_session_id.is_(None))
        ).all()
        outstanding: list[tuple[int, str]] = []
        for project_id, workspace_path, stored_key, runtime_type, daemon_id in rows:
            desired = _project_workspace_key(
                str(runtime_type),
                str(daemon_id) if daemon_id else None,
                str(workspace_path),
            )
            if stored_key != desired:
                outstanding.append((project_id, desired))
        return outstanding

    def _backfill_project_workspace_keys(self) -> None:
        with self._lock, self._sessionmaker() as s:
            for project_id, workspace_key in self._outstanding_workspace_key_updates(s):
                s.execute(
                    sa.update(AgentBoardProjectRow)
                    .where(AgentBoardProjectRow.id == project_id)
                    .values(workspace_key=workspace_key)
                )
            s.flush()
            s.execute(
                sa.text(
                    "CREATE UNIQUE INDEX IF NOT EXISTS "
                    "uq_agent_board_project_workspace "
                    "ON agent_board_project (user_id, workspace_key)"
                )
            )
            s.commit()

    def _backfill_project_owner_members(self) -> None:
        """Give every existing project an ``owner`` member row from its creator.

        Idempotent: only projects lacking any member row get one, seeded from
        ``project.user_id`` and carrying over the legacy per-project favorite
        flag onto the owner's member row.
        """
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            rows = s.execute(
                sa.select(
                    AgentBoardProjectRow.id,
                    AgentBoardProjectRow.user_id,
                    AgentBoardProjectRow.is_favorite,
                ).where(
                    ~sa.exists().where(
                        AgentBoardProjectMemberRow.project_id
                        == AgentBoardProjectRow.id
                    )
                )
            ).all()
            for project_id, user_id, is_favorite in rows:
                s.execute(
                    db.dialect_insert(s)(AgentBoardProjectMemberRow)
                    .values(
                        project_id=project_id,
                        user_id=user_id,
                        role="owner",
                        is_favorite=bool(is_favorite),
                        added_by=user_id,
                        added_at=now,
                    )
                    .on_conflict_do_nothing(
                        index_elements=["project_id", "user_id"]
                    )
                )
            s.commit()

    def close(self) -> None:
        """兼容旧调用点的 no-op：连接生命周期由共享 engine 注册表管理。"""

    # ── CRUD ────────────────────────────────────────────────────────────────

    def list_for_user(self, user_id: str) -> list[AgentBoardProject]:
        with self._sessionmaker() as s:
            rows = s.execute(
                sa.select(*_PROJECT_COLUMNS)
                .where(
                    AgentBoardProjectRow.user_id == user_id,
                    AgentBoardProjectRow.owner_session_id.is_(None),
                )
                .order_by(AgentBoardProjectRow.created_at.desc())
            ).all()
        return [_row_to_project(r) for r in rows]

    def list_all_projects(self) -> list[AgentBoardProject]:
        with self._sessionmaker() as s:
            rows = s.execute(
                sa.select(*_PROJECT_COLUMNS).order_by(
                    AgentBoardProjectRow.created_at.desc()
                )
            ).all()
        return [_row_to_project(row) for row in rows]

    def list_favorites_for_user(self, user_id: str) -> list[AgentBoardProject]:
        with self._sessionmaker() as s:
            rows = s.execute(
                sa.select(*_PROJECT_COLUMNS_MEMBER_FAV)
                .join(
                    AgentBoardProjectMemberRow,
                    AgentBoardProjectMemberRow.project_id == AgentBoardProjectRow.id,
                )
                .where(
                    AgentBoardProjectMemberRow.user_id == user_id,
                    AgentBoardProjectMemberRow.is_favorite.is_(True),
                    AgentBoardProjectRow.owner_session_id.is_(None),
                )
                .order_by(
                    AgentBoardProjectRow.updated_at.desc(),
                    AgentBoardProjectRow.created_at.desc(),
                )
            ).all()
        return [_row_to_project(r) for r in rows]

    def get(self, project_id: int) -> AgentBoardProject | None:
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(*_PROJECT_COLUMNS).where(
                    AgentBoardProjectRow.id == project_id
                )
            ).first()
        return _row_to_project(row) if row else None

    def get_for_user(self, project_id: int, user_id: str) -> AgentBoardProject | None:
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(*_PROJECT_COLUMNS).where(
                    AgentBoardProjectRow.id == project_id,
                    AgentBoardProjectRow.user_id == user_id,
                )
            ).first()
        return _row_to_project(row) if row else None

    def get_by_session_for_user(
        self, session_id: str, user_id: str
    ) -> AgentBoardProject | None:
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(*_PROJECT_COLUMNS)
                .select_from(AgentBoardProjectRow)
                .join(
                    AgentBoardSessionRow,
                    AgentBoardSessionRow.project_id == AgentBoardProjectRow.id,
                )
                .where(
                    AgentBoardSessionRow.session_id == session_id,
                    AgentBoardProjectRow.user_id == user_id,
                )
                .order_by(AgentBoardSessionRow.created_at.asc())
                .limit(1)
            ).first()
        return _row_to_project(row) if row else None

    def get_or_create_session_container(
        self,
        session_id: str,
        *,
        user_id: str,
        name: str,
        workspace_path: str,
        runtime_type: str = "sandbox",
        daemon_id: str | None = None,
        solution_id: str = "",
        biz_role_id: str = "",
    ) -> AgentBoardProject:
        """Return the task container owned by ``session_id``, aligned with it.

        Single entry point on purpose: the container is only a holder for one
        conversation's tasks, so every fetch creates it if missing and then
        re-aligns the three things that must follow that conversation — where
        it works, what runtime it is bound to, and which agent it delegates to.
        Aligning on the create path alone leaves the other paths stale.
        """
        with self._lock:
            container = self.get_by_owner_session(session_id)
            if container is None:
                try:
                    container = self.create(
                        user_id=user_id,
                        name=name,
                        description="",
                        workspace_path=workspace_path,
                        create_mode="session",
                        runtime_type=runtime_type,
                        daemon_id=daemon_id,
                        owner_session_id=session_id,
                    )
                except IntegrityError:
                    # 这把锁只在本进程内有效。多 worker 部署里两个首次请求可能
                    # 同时看到"还没有容器"，输的那个撞上 owner_session_id 唯一
                    # 索引——首次使用仍应是幂等的，读回赢家建好的那条即可。
                    container = self.get_by_owner_session(session_id)
                    if container is None:
                        raise
            # 每条返回路径都要对一遍 default 配置，不能只在新建那次对。create()
            # 自己已经提交了一条 app-dev 的 seed 配置，改成对话的 Solution 是另一
            # 个事务：中间挂掉、或者撞索引的那个请求先返回，之后 `--agent default`
            # 排出来的就还是 app-dev 的 run。
            container = (
                self._align_container_workspace(
                    container, workspace_path, runtime_type, daemon_id
                )
                or container
            )
            self._align_container_default_agent(
                container.id, solution_id, biz_role_id
            )
            return container

    def _align_container_default_agent(
        self,
        container_id: int,
        solution_id: str,
        biz_role_id: str,
    ) -> None:
        if not solution_id:
            return
        target_role = biz_role_id or "default"
        for config in self.list_agent_configs(container_id):
            if config.agent_key != "default":
                continue
            if (config.solution_id, config.biz_role_id) == (
                solution_id,
                target_role,
            ):
                return
            self.update_agent_config(
                config.id,
                container_id,
                solution_id=solution_id,
                biz_role_id=target_role,
            )
            return

    def _align_container_workspace(
        self,
        current: AgentBoardProject,
        workspace_path: str,
        runtime_type: str,
        daemon_id: str | None,
    ) -> AgentBoardProject | None:
        """Follow the owning conversation when it moves or rebinds.

        A plain chat can still switch its own working directory (``cd``), and
        the container is only a holder for that conversation's tasks — so the
        next task must run where the user is now, not where the container was
        created.
        """
        container_id = current.id
        binding = self.get_runtime(container_id)
        workspace_moved = current.workspace_path != workspace_path
        runtime_rebound = binding is None or (
            binding.runtime_type,
            binding.daemon_id,
        ) != (runtime_type, daemon_id)
        if not workspace_moved and not runtime_rebound:
            return current
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            if workspace_moved:
                s.execute(
                    sa.update(AgentBoardProjectRow)
                    .where(AgentBoardProjectRow.id == container_id)
                    .values(workspace_path=workspace_path, updated_at=now)
                )
            if runtime_rebound:
                s.execute(
                    sa.update(AgentBoardProjectRuntimeRow)
                    .where(AgentBoardProjectRuntimeRow.project_id == container_id)
                    .values(
                        runtime_type=runtime_type,
                        daemon_id=daemon_id,
                        bound_at=now,
                    )
                )
            s.commit()
        return self.get(container_id)

    def get_by_owner_session(self, session_id: str) -> AgentBoardProject | None:
        """Return the task container this session owns, if it has one.

        Deliberately separate from :meth:`get_by_session`: a container carries
        no ``agent_board_session`` row, so plain conversations keep behaving
        like plain conversations everywhere that branches on project membership.
        """
        if not session_id:
            return None
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(*_PROJECT_COLUMNS).where(
                    AgentBoardProjectRow.owner_session_id == session_id
                )
            ).first()
        return _row_to_project(row) if row else None

    def get_by_session(self, session_id: str) -> AgentBoardProject | None:
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(*_PROJECT_COLUMNS)
                .select_from(AgentBoardProjectRow)
                .join(
                    AgentBoardSessionRow,
                    AgentBoardSessionRow.project_id == AgentBoardProjectRow.id,
                )
                .where(AgentBoardSessionRow.session_id == session_id)
                .order_by(AgentBoardSessionRow.created_at.asc())
                .limit(1)
            ).first()
        return _row_to_project(row) if row else None

    # ── Members ─────────────────────────────────────────────────────────────

    def list_for_member(self, user_id: str) -> list[AgentBoardProject]:
        """Projects the user participates in (as owner or member)."""
        with self._sessionmaker() as s:
            rows = s.execute(
                sa.select(*_PROJECT_COLUMNS_MEMBER_FAV)
                .join(
                    AgentBoardProjectMemberRow,
                    AgentBoardProjectMemberRow.project_id == AgentBoardProjectRow.id,
                )
                .where(
                    AgentBoardProjectMemberRow.user_id == user_id,
                    # 任务容器不是软件工厂项目，不进项目列表。
                    AgentBoardProjectRow.owner_session_id.is_(None),
                )
                .order_by(AgentBoardProjectRow.created_at.desc())
            ).all()
        return [_row_to_project(r) for r in rows]

    def get_for_member(
        self, project_id: int, user_id: str
    ) -> AgentBoardProject | None:
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(*_PROJECT_COLUMNS_MEMBER_FAV)
                .join(
                    AgentBoardProjectMemberRow,
                    AgentBoardProjectMemberRow.project_id == AgentBoardProjectRow.id,
                )
                .where(
                    AgentBoardProjectRow.id == project_id,
                    AgentBoardProjectMemberRow.user_id == user_id,
                )
            ).first()
        return _row_to_project(row) if row else None

    # is_member / is_owner / list_members / add_member / remove_member and the
    # pending-member stash live in MemberStoreMixin (_member_store.py).

    def create(
        self,
        user_id: str,
        name: str,
        description: str,
        workspace_path: str,
        create_mode: str,
        *,
        runtime_type: str = "sandbox",
        daemon_id: str | None = None,
        member_user_ids: list[str] | None = None,
        owner_session_id: str | None = None,
    ) -> AgentBoardProject:
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.insert(AgentBoardProjectRow)
                .values(
                    user_id=user_id,
                    name=name,
                    description=description,
                    workspace_path=workspace_path,
                    owner_session_id=owner_session_id,
                    workspace_key=_project_workspace_key(
                        runtime_type,
                        daemon_id,
                        workspace_path,
                        owner_session_id,
                    ),
                    create_mode=create_mode,
                    status="pending",
                    created_at=now,
                    updated_at=now,
                )
                .returning(AgentBoardProjectRow.id)
            )
            project_id = result.scalar_one()
            s.execute(
                sa.insert(AgentBoardProjectRuntimeRow).values(
                    project_id=project_id,
                    runtime_type=runtime_type,
                    daemon_id=daemon_id,
                    bound_at=now,
                )
            )
            s.execute(
                sa.insert(AgentBoardProjectMemberRow).values(
                    project_id=project_id,
                    user_id=user_id,
                    role="owner",
                    is_favorite=False,
                    added_by=user_id,
                    added_at=now,
                )
            )
            for member_id in dict.fromkeys(member_user_ids or ()):
                if member_id == user_id:
                    continue
                s.execute(
                    db.dialect_insert(s)(AgentBoardProjectMemberRow)
                    .values(
                        project_id=project_id,
                        user_id=member_id,
                        role="member",
                        is_favorite=False,
                        added_by=user_id,
                        added_at=now,
                    )
                    .on_conflict_do_nothing(
                        index_elements=["project_id", "user_id"]
                    )
                )
            self.seed_default_agents(project_id, s)
            row = s.execute(
                sa.select(*_PROJECT_COLUMNS).where(
                    AgentBoardProjectRow.id == project_id,
                    AgentBoardProjectRow.user_id == user_id,
                )
            ).first()
            s.commit()
        assert row is not None
        return _row_to_project(row)

    def update_fields(
        self,
        project_id: int,
        viewer_user_id: str,
        *,
        name: str | None = None,
        description: str | None = None,
    ) -> AgentBoardProject | None:
        """Update editable project fields. Membership is enforced by the caller.

        ``viewer_user_id`` only selects whose per-member favorite flag is
        returned in the resulting projection, not who is allowed to edit.
        """
        values: dict[str, str] = {}
        if name is not None:
            values["name"] = name
        if description is not None:
            values["description"] = description
        if not values:
            return self.get_for_member(project_id, viewer_user_id)
        values["updated_at"] = _now_iso()
        with self._lock, self._sessionmaker() as s:
            s.execute(
                sa.update(AgentBoardProjectRow)
                .where(AgentBoardProjectRow.id == project_id)
                .values(**values)
            )
            s.commit()
        return self.get_for_member(project_id, viewer_user_id)

    def update_name_if_matches(
        self,
        project_id: int,
        viewer_user_id: str,
        *,
        expected_name: str,
        name: str,
    ) -> AgentBoardProject | None:
        """Atomically rename a project only while its current name matches."""
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.update(AgentBoardProjectRow)
                .where(
                    AgentBoardProjectRow.id == project_id,
                    AgentBoardProjectRow.name == expected_name,
                )
                .values(name=name, updated_at=_now_iso())
            )
            s.commit()
        if result.rowcount != 1:
            return None
        return self.get_for_member(project_id, viewer_user_id)

    def get_runtime(self, project_id: int) -> AgentBoardProjectRuntime | None:
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(
                    AgentBoardProjectRuntimeRow.project_id,
                    AgentBoardProjectRuntimeRow.runtime_type,
                    AgentBoardProjectRuntimeRow.daemon_id,
                    AgentBoardProjectRuntimeRow.bound_at,
                ).where(AgentBoardProjectRuntimeRow.project_id == project_id)
            ).first()
        if row is None:
            return None
        return AgentBoardProjectRuntime(
            project_id=int(row[0]),
            runtime_type=str(row[1]),
            daemon_id=str(row[2]) if row[2] is not None else None,
            bound_at=str(row[3]),
        )

    def delete_for_user(self, project_id: int, user_id: str) -> bool:
        with self._lock, self._sessionmaker() as s:
            project = s.execute(
                sa.select(AgentBoardProjectRow.id).where(
                    AgentBoardProjectRow.id == project_id,
                    AgentBoardProjectRow.user_id == user_id,
                )
            ).scalar_one_or_none()
            if project is None:
                return False
            s.execute(
                sa.delete(AppDevPortLeaseRow).where(
                    AppDevPortLeaseRow.scope_kind == "project",
                    AppDevPortLeaseRow.scope_id == str(project_id),
                )
            )
            result = s.execute(
                sa.delete(AgentBoardProjectRow).where(
                    AgentBoardProjectRow.id == project_id,
                    AgentBoardProjectRow.user_id == user_id,
                )
            )
            s.commit()
        return db.rowcount(result) > 0

    def set_favorite_for_user(
        self, project_id: int, user_id: str, is_favorite: bool
    ) -> AgentBoardProject | None:
        """Favorite is a per-member preference stored on the member row."""
        with self._lock, self._sessionmaker() as s:
            s.execute(
                sa.update(AgentBoardProjectMemberRow)
                .where(
                    AgentBoardProjectMemberRow.project_id == project_id,
                    AgentBoardProjectMemberRow.user_id == user_id,
                )
                .values(is_favorite=is_favorite)
            )
            row = s.execute(
                sa.select(*_PROJECT_COLUMNS_MEMBER_FAV)
                .join(
                    AgentBoardProjectMemberRow,
                    AgentBoardProjectMemberRow.project_id == AgentBoardProjectRow.id,
                )
                .where(
                    AgentBoardProjectRow.id == project_id,
                    AgentBoardProjectMemberRow.user_id == user_id,
                )
            ).first()
            s.commit()
        return _row_to_project(row) if row else None

    # ── Sessions ────────────────────────────────────────────────────────────

    def list_sessions(self, project_id: int) -> list[AgentBoardSession]:
        with self._sessionmaker() as s:
            rows = s.execute(
                sa.select(*_SESSION_COLUMNS)
                .where(AgentBoardSessionRow.project_id == project_id)
                .order_by(AgentBoardSessionRow.created_at.asc())
            ).all()
        return [_row_to_session(r) for r in rows]

    def list_session_links(self, session_ids: Collection[str]) -> list[AgentBoardSession]:
        ids = tuple(session_ids)
        if not ids:
            return []
        with self._sessionmaker() as s:
            rows = s.execute(
                sa.select(*_SESSION_COLUMNS).where(
                    AgentBoardSessionRow.session_id.in_(ids)
                )
            ).all()
        return [_row_to_session(r) for r in rows]

    def add_session(
        self,
        project_id: int,
        session_id: str,
        session_type: str,
        label: str,
        solution_id: str,
        biz_role_id: str,
        board_task_id: int | None = None,
        board_task_origin_session_id: str | None = None,
    ) -> AgentBoardSession:
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            row = s.execute(
                sa.insert(AgentBoardSessionRow)
                .values(
                    project_id=project_id,
                    session_id=session_id,
                    session_type=session_type,
                    label=label,
                    solution_id=solution_id,
                    biz_role_id=biz_role_id,
                    created_at=now,
                    board_task_id=board_task_id,
                    board_task_origin_session_id=board_task_origin_session_id,
                )
                .returning(*_SESSION_COLUMNS)
            ).first()
            s.commit()
        assert row is not None
        return _row_to_session(row)

    def remove_session(self, project_id: int, session_id: str) -> bool:
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.delete(AgentBoardSessionRow).where(
                    AgentBoardSessionRow.project_id == project_id,
                    AgentBoardSessionRow.session_id == session_id,
                )
            )
            s.commit()
        return db.rowcount(result) > 0

    # Agent configs live in AgentConfigStoreMixin (_agent_config_store.py).

    # ── Board Tasks ────────────────────────────────────────────────────────

    def _archive_stale_done_tasks(self, project_id: int, s: Session) -> None:
        now = datetime.now(timezone.utc)
        threshold = now - _DONE_AUTO_ARCHIVE_AFTER
        rows = s.execute(
            sa.select(AgentBoardTaskRow.id, AgentBoardTaskRow.updated_at).where(
                AgentBoardTaskRow.project_id == project_id,
                AgentBoardTaskRow.status == AgentBoardTaskStatus.DONE,
            )
        ).all()
        stale_ids = [
            row[0]
            for row in rows
            if (updated_at := _parse_iso_datetime(str(row[1]))) is not None
            and updated_at <= threshold
        ]
        if not stale_ids:
            return
        archive_time = now.isoformat()
        s.execute(
            sa.update(AgentBoardTaskRow)
            .where(
                AgentBoardTaskRow.project_id == project_id,
                AgentBoardTaskRow.id.in_(stale_ids),
            )
            .values(status=AgentBoardTaskStatus.ARCHIVE, updated_at=archive_time)
        )

    def list_tasks(self, project_id: int) -> list[AgentBoardTask]:
        # _archive_stale_done_tasks 是隐式写副作用：按写方法对待（保留锁 + 可写事务）。
        with self._lock, self._sessionmaker() as s:
            self._archive_stale_done_tasks(project_id, s)
            rows = s.execute(
                sa.select(*_TASK_COLUMNS)
                .where(AgentBoardTaskRow.project_id == project_id)
                .order_by(
                    AgentBoardTaskRow.created_at.asc(), AgentBoardTaskRow.id.asc()
                )
            ).all()
            s.commit()
        return [_row_to_task(r) for r in rows]

    def create_task(
        self,
        project_id: int,
        *,
        title: str,
        description: str = "",
        status: AgentBoardTaskStatus,
        assignee_type: str,
        assignee_name: str,
        agent_config_id: int | None = None,
        assignee_user_id: str | None = None,
        session_id: str | None = None,
        solution_id: str | None = None,
        biz_role_id: str | None = None,
        origin_session_id: str | None = None,
        execution_json: str = "{}",
        queue_run: bool = False,
    ) -> AgentBoardTask:
        if queue_run and assignee_type != "agent":
            raise ValueError("only agent tasks can queue an initial run")
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            row = s.execute(
                sa.insert(AgentBoardTaskRow)
                .values(
                    project_id=project_id,
                    title=title,
                    description=description,
                    status=status,
                    assignee_type=assignee_type,
                    assignee_name=assignee_name,
                    assignee_user_id=assignee_user_id,
                    agent_config_id=agent_config_id,
                    session_id=session_id,
                    solution_id=solution_id,
                    biz_role_id=biz_role_id,
                    origin_session_id=origin_session_id,
                    execution_json=execution_json,
                    created_at=now,
                    updated_at=now,
                )
                .returning(*_TASK_COLUMNS)
            ).first()
            assert row is not None
            if queue_run:
                task = _row_to_task(row)
                insert_queued_task_run(
                    s,
                    task=task,
                    execution_json=execution_json,
                    now=now,
                )
                row = s.execute(
                    sa.select(*_TASK_COLUMNS).where(
                        AgentBoardTaskRow.id == task.id
                    )
                ).first()
            s.commit()
        assert row is not None
        return _row_to_task(row)

    def update_task(
        self,
        task_id: int,
        project_id: int,
        *,
        title: str | object = _UNSET,
        description: str | object = _UNSET,
        status: AgentBoardTaskStatus | object = _UNSET,
        assignee_type: str | object = _UNSET,
        assignee_name: str | object = _UNSET,
        assignee_user_id: str | None | object = _UNSET,
        agent_config_id: int | None | object = _UNSET,
        session_id: str | None | object = _UNSET,
        solution_id: str | None | object = _UNSET,
        biz_role_id: str | None | object = _UNSET,
        origin_session_id: str | None | object = _UNSET,
        execution_json: str | object = _UNSET,
        active_run_id: int | None | object = _UNSET,
        queue_run: bool = False,
    ) -> AgentBoardTask | None:
        values: dict[str, object] = {}
        for field, value in (
            ("title", title),
            ("description", description),
            ("status", status),
            ("assignee_type", assignee_type),
            ("assignee_name", assignee_name),
            ("assignee_user_id", assignee_user_id),
            ("agent_config_id", agent_config_id),
            ("session_id", session_id),
            ("solution_id", solution_id),
            ("biz_role_id", biz_role_id),
            ("origin_session_id", origin_session_id),
            ("execution_json", execution_json),
            ("active_run_id", active_run_id),
        ):
            if value is _UNSET:
                continue
            values[field] = value
        if not values and not queue_run:
            return self.get_task(task_id, project_id)
        now = _now_iso()
        values["updated_at"] = now
        with self._lock, self._sessionmaker() as s:
            s.execute(
                sa.update(AgentBoardTaskRow)
                .where(
                    AgentBoardTaskRow.id == task_id,
                    AgentBoardTaskRow.project_id == project_id,
                )
                .values(**values)
            )
            row = s.execute(
                sa.select(*_TASK_COLUMNS).where(
                    AgentBoardTaskRow.id == task_id,
                    AgentBoardTaskRow.project_id == project_id,
                )
            ).first()
            if queue_run and row is not None:
                task = _row_to_task(row)
                if task.assignee_type != "agent":
                    raise ValueError("only agent tasks can queue a run")
                insert_queued_task_run(
                    s,
                    task=task,
                    execution_json=task.execution_json,
                    now=now,
                )
                row = s.execute(
                    sa.select(*_TASK_COLUMNS).where(
                        AgentBoardTaskRow.id == task_id,
                        AgentBoardTaskRow.project_id == project_id,
                    )
                ).first()
            s.commit()
        return _row_to_task(row) if row else None

    def get_task(self, task_id: int, project_id: int) -> AgentBoardTask | None:
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(*_TASK_COLUMNS).where(
                    AgentBoardTaskRow.id == task_id,
                    AgentBoardTaskRow.project_id == project_id,
                )
            ).first()
        return _row_to_task(row) if row else None

    def get_task_by_session(self, session_id: str) -> AgentBoardTask | None:
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(*_TASK_COLUMNS)
                .where(AgentBoardTaskRow.session_id == session_id)
                .order_by(AgentBoardTaskRow.id.desc())
                .limit(1)
            ).first()
        return _row_to_task(row) if row else None

    def is_board_task_execution_session(self, session_id: str) -> bool:
        """Current pointer, historical run, or project link still owned by a card."""
        current = sa.select(AgentBoardTaskRow.id).where(
            AgentBoardTaskRow.session_id == session_id
        ).exists()
        historical_run = (
            sa.select(AgentBoardTaskRunRow.id)
            .join(AgentBoardTaskRow, AgentBoardTaskRow.id == AgentBoardTaskRunRow.task_id)
            .where(AgentBoardTaskRunRow.session_id == session_id)
            .exists()
        )
        linked = (
            sa.select(AgentBoardSessionRow.id)
            .join(AgentBoardTaskRow, AgentBoardTaskRow.id == AgentBoardSessionRow.board_task_id)
            .where(AgentBoardSessionRow.session_id == session_id)
            .exists()
        )
        with self._sessionmaker() as s:
            return bool(s.scalar(sa.select(sa.or_(current, historical_run, linked))))

    def delete_task(self, task_id: int, project_id: int) -> bool:
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.delete(AgentBoardTaskRow).where(
                    AgentBoardTaskRow.id == task_id,
                    AgentBoardTaskRow.project_id == project_id,
                )
            )
            s.commit()
        return db.rowcount(result) > 0

    # Task events live in TaskEventStoreMixin (_task_event_store.py).
