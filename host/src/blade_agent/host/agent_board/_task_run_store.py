"""Transactional helpers shared by Agent Board task/run persistence."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from threading import Lock
from typing import cast

import sqlalchemy as sa
from sqlalchemy.orm import Session, sessionmaker

from .. import db
from ..db_models import AgentBoardTask as AgentBoardTaskRow
from ..db_models import AgentBoardTaskEvent as AgentBoardTaskEventRow
from ..db_models import AgentBoardTaskRun as AgentBoardTaskRunRow
from .models import (
    NONTERMINAL_TASK_RUN_STATES,
    TERMINAL_TASK_RUN_STATES,
    AgentBoardRunCleanupState,
    AgentBoardTask,
    AgentBoardTaskRun,
    AgentBoardTaskRunState,
    AgentBoardTaskStatus,
)

TASK_COLUMNS = (
    AgentBoardTaskRow.id,
    AgentBoardTaskRow.project_id,
    AgentBoardTaskRow.title,
    AgentBoardTaskRow.description,
    AgentBoardTaskRow.status,
    AgentBoardTaskRow.assignee_type,
    AgentBoardTaskRow.assignee_name,
    AgentBoardTaskRow.agent_config_id,
    AgentBoardTaskRow.session_id,
    AgentBoardTaskRow.solution_id,
    AgentBoardTaskRow.biz_role_id,
    AgentBoardTaskRow.origin_session_id,
    AgentBoardTaskRow.execution_json,
    AgentBoardTaskRow.active_run_id,
    AgentBoardTaskRow.created_at,
    AgentBoardTaskRow.updated_at,
    AgentBoardTaskRow.assignee_user_id,
)

TASK_RUN_COLUMNS = (
    AgentBoardTaskRunRow.id,
    AgentBoardTaskRunRow.project_id,
    AgentBoardTaskRunRow.task_id,
    AgentBoardTaskRunRow.generation,
    AgentBoardTaskRunRow.state,
    AgentBoardTaskRunRow.instruction,
    AgentBoardTaskRunRow.session_id,
    AgentBoardTaskRunRow.solution_id,
    AgentBoardTaskRunRow.biz_role_id,
    AgentBoardTaskRunRow.origin_session_id,
    AgentBoardTaskRunRow.execution_json,
    AgentBoardTaskRunRow.error,
    AgentBoardTaskRunRow.created_at,
    AgentBoardTaskRunRow.updated_at,
    AgentBoardTaskRunRow.cleaned_at,
    AgentBoardTaskRunRow.runner_run_id,
    AgentBoardTaskRunRow.cleanup_state,
    AgentBoardTaskRunRow.cleanup_lease_until,
    AgentBoardTaskRunRow.cleanup_attempts,
)

TASK_EVENT_COLUMNS = (
    AgentBoardTaskEventRow.id,
    AgentBoardTaskEventRow.project_id,
    AgentBoardTaskEventRow.task_id,
    AgentBoardTaskEventRow.session_id,
    AgentBoardTaskEventRow.source_id,
    AgentBoardTaskEventRow.kind,
    AgentBoardTaskEventRow.description,
    AgentBoardTaskEventRow.err_msg,
    AgentBoardTaskEventRow.actor,
    AgentBoardTaskEventRow.payload_json,
    AgentBoardTaskEventRow.created_at,
    AgentBoardTaskEventRow.run_id,
)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def row_to_task_run(row) -> AgentBoardTaskRun:  # noqa: ANN001
    return AgentBoardTaskRun(
        id=row[0],
        project_id=row[1],
        task_id=row[2],
        generation=row[3],
        state=AgentBoardTaskRunState(row[4]),
        instruction=row[5] or "",
        session_id=row[6],
        solution_id=row[7] or "",
        biz_role_id=row[8] or "",
        origin_session_id=row[9],
        execution_json=row[10] or "{}",
        error=row[11] or "",
        created_at=row[12],
        updated_at=row[13],
        cleaned_at=row[14] if len(row) > 14 else None,
        runner_run_id=row[15] if len(row) > 15 else None,
        cleanup_state=(
            AgentBoardRunCleanupState(row[16])
            if len(row) > 16 and row[16]
            else AgentBoardRunCleanupState.PENDING
        ),
        cleanup_lease_until=row[17] if len(row) > 17 else None,
        cleanup_attempts=row[18] if len(row) > 18 else 0,
    )


_STOPPABLE_RUN_STATES = (
    AgentBoardTaskRunState.QUEUED,
    AgentBoardTaskRunState.STARTING,
    AgentBoardTaskRunState.RUNNING,
)


def _fence_task_run_stop(
    session: Session,
    active_run_id: int,
    *,
    now: str,
) -> tuple[AgentBoardTaskRun, AgentBoardTaskRunState] | None:
    previous_state_value = session.execute(
        sa.select(AgentBoardTaskRunRow.state).where(
            AgentBoardTaskRunRow.id == active_run_id,
            AgentBoardTaskRunRow.state.in_(_STOPPABLE_RUN_STATES),
        )
    ).scalar_one_or_none()
    if previous_state_value is None:
        return None
    previous_state = AgentBoardTaskRunState(previous_state_value)
    run_row = session.execute(
        sa.update(AgentBoardTaskRunRow)
        .where(
            AgentBoardTaskRunRow.id == active_run_id,
            AgentBoardTaskRunRow.state.in_(_STOPPABLE_RUN_STATES),
        )
        .values(
            state=AgentBoardTaskRunState.STOPPING,
            updated_at=now,
        )
        .returning(*TASK_RUN_COLUMNS)
    ).first()
    if run_row is None:
        return None
    return row_to_task_run(run_row), previous_state


def insert_queued_task_run(
    session: Session,
    *,
    task: AgentBoardTask,
    execution_json: str,
    now: str,
) -> None:
    """Insert the next generation and bind it in the current transaction."""
    generation = (
        session.execute(
            sa.select(sa.func.max(AgentBoardTaskRunRow.generation)).where(
                AgentBoardTaskRunRow.task_id == task.id
            )
        ).scalar_one()
        or 0
    )
    run_id = session.execute(
        sa.insert(AgentBoardTaskRunRow)
        .values(
            project_id=task.project_id,
            task_id=task.id,
            generation=generation + 1,
            state=AgentBoardTaskRunState.QUEUED,
            instruction="",
            session_id=None,
            solution_id=task.solution_id or "",
            biz_role_id=task.biz_role_id or "",
            origin_session_id=task.origin_session_id,
            execution_json=execution_json,
            error="",
            created_at=now,
            updated_at=now,
        )
        .returning(AgentBoardTaskRunRow.id)
    ).scalar_one()
    session.execute(
        sa.update(AgentBoardTaskRow)
        .where(AgentBoardTaskRow.id == task.id)
        .values(active_run_id=run_id, updated_at=now)
    )


class TaskRunStoreMixin:
    """Task-run persistence separated from the project/task store."""

    _lock: Lock
    _sessionmaker: sessionmaker[Session]

    def create_task_run(
        self,
        task_id: int,
        project_id: int,
        *,
        instruction: str = "",
        reuse_execution: bool = False,
    ) -> AgentBoardTaskRun | None:
        """Create the next immutable execution generation for an agent task."""
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            task_row = s.execute(
                sa.select(AgentBoardTaskRow)
                .where(
                    AgentBoardTaskRow.id == task_id,
                    AgentBoardTaskRow.project_id == project_id,
                    AgentBoardTaskRow.assignee_type == "agent",
                    AgentBoardTaskRow.status.in_(
                        [
                            AgentBoardTaskStatus.TODO,
                            AgentBoardTaskStatus.REVIEW,
                        ]
                    ),
                )
                .with_for_update()
            ).scalar_one_or_none()
            if task_row is None:
                s.commit()
                return None
            if task_row.active_run_id is not None:
                active_state = s.execute(
                    sa.select(AgentBoardTaskRunRow.state).where(
                        AgentBoardTaskRunRow.id == task_row.active_run_id
                    )
                ).scalar_one_or_none()
                if active_state is not None and not AgentBoardTaskRunState(
                    active_state
                ).is_terminal:
                    s.commit()
                    return None
            latest_generation = (
                s.execute(
                    sa.select(sa.func.max(AgentBoardTaskRunRow.generation)).where(
                        AgentBoardTaskRunRow.task_id == task_id
                    )
                ).scalar_one()
                or 0
            )
            execution_json = (
                task_row.execution_json if reuse_execution else "{}"
            )
            run_row = s.execute(
                sa.insert(AgentBoardTaskRunRow)
                .values(
                    project_id=project_id,
                    task_id=task_id,
                    generation=latest_generation + 1,
                    state=AgentBoardTaskRunState.QUEUED,
                    instruction=instruction.strip(),
                    session_id=None,
                    solution_id=task_row.solution_id or "",
                    biz_role_id=task_row.biz_role_id or "",
                    origin_session_id=task_row.origin_session_id,
                    execution_json=execution_json,
                    error="",
                    created_at=now,
                    updated_at=now,
                )
                .returning(*TASK_RUN_COLUMNS)
            ).first()
            assert run_row is not None
            run = row_to_task_run(run_row)
            s.execute(
                sa.update(AgentBoardTaskRow)
                .where(
                    AgentBoardTaskRow.id == task_id,
                    AgentBoardTaskRow.project_id == project_id,
                )
                .values(
                    active_run_id=run.id,
                    status=AgentBoardTaskStatus.TODO,
                    session_id=None,
                    execution_json=execution_json,
                    updated_at=now,
                )
            )
            s.commit()
        return run

    def get_task_run(
        self,
        run_id: int,
        *,
        task_id: int | None = None,
        project_id: int | None = None,
    ) -> AgentBoardTaskRun | None:
        conditions = [AgentBoardTaskRunRow.id == run_id]
        if task_id is not None:
            conditions.append(AgentBoardTaskRunRow.task_id == task_id)
        if project_id is not None:
            conditions.append(AgentBoardTaskRunRow.project_id == project_id)
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(*TASK_RUN_COLUMNS).where(*conditions)
            ).first()
        return row_to_task_run(row) if row else None

    def get_active_task_run(
        self, task_id: int, project_id: int
    ) -> AgentBoardTaskRun | None:
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(*TASK_RUN_COLUMNS)
                .join(
                    AgentBoardTaskRow,
                    AgentBoardTaskRow.active_run_id == AgentBoardTaskRunRow.id,
                )
                .where(
                    AgentBoardTaskRow.id == task_id,
                    AgentBoardTaskRow.project_id == project_id,
                )
            ).first()
        return row_to_task_run(row) if row else None

    def has_open_task_run(self, session_id: str) -> bool:
        """这条会话此刻是不是某个还没跑完的看板 run 的执行现场。

        专业设计任务的会话是前台的（要进左侧对话列表），所以 `is_headless` 不再
        能代表"看板正在这条会话上执行"。要问这件事的地方都问这里。
        """
        if not session_id:
            return False
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(AgentBoardTaskRunRow.id).where(
                    AgentBoardTaskRunRow.session_id == session_id,
                    AgentBoardTaskRunRow.state.in_(NONTERMINAL_TASK_RUN_STATES),
                )
            ).first()
        return row is not None

    def list_open_task_runs(self) -> list[AgentBoardTaskRun]:
        with self._sessionmaker() as s:
            rows = s.execute(
                sa.select(*TASK_RUN_COLUMNS)
                .join(
                    AgentBoardTaskRow,
                    AgentBoardTaskRow.active_run_id == AgentBoardTaskRunRow.id,
                )
                .where(
                    AgentBoardTaskRunRow.state.in_(NONTERMINAL_TASK_RUN_STATES)
                )
                .order_by(AgentBoardTaskRunRow.id.asc())
            ).all()
        return [row_to_task_run(row) for row in rows]

    def claim_task_run(self, run_id: int) -> AgentBoardTaskRun | None:
        """Claim one queued generation; only one service can win."""
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            row = s.execute(
                sa.update(AgentBoardTaskRunRow)
                .where(
                    AgentBoardTaskRunRow.id == run_id,
                    AgentBoardTaskRunRow.state
                    == AgentBoardTaskRunState.QUEUED,
                    sa.exists().where(
                        AgentBoardTaskRow.active_run_id == run_id,
                        AgentBoardTaskRow.assignee_type == "agent",
                        AgentBoardTaskRow.status == AgentBoardTaskStatus.TODO,
                    ),
                )
                .values(
                    state=AgentBoardTaskRunState.STARTING,
                    updated_at=now,
                )
                .returning(*TASK_RUN_COLUMNS)
            ).first()
            s.commit()
        return row_to_task_run(row) if row else None

    def record_task_run_runner_id(
        self, run_id: int, runner_run_id: str,
    ) -> bool:
        """Remember which runner run this board run started.

        Written when the run is handed to the runner and never rewritten: it is
        the identity the cleanup fence compares against the session's history, so
        a later turn holding the session is distinguishable from this one still
        being the last thing that happened there.
        """
        if not runner_run_id:
            return False
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.update(AgentBoardTaskRunRow)
                .where(
                    AgentBoardTaskRunRow.id == run_id,
                    sa.or_(
                        AgentBoardTaskRunRow.runner_run_id.is_(None),
                        AgentBoardTaskRunRow.runner_run_id == "",
                    ),
                )
                .values(runner_run_id=runner_run_id)
            )
            s.commit()
        return db.rowcount(result) > 0

    def bind_task_run_session(
        self,
        run_id: int,
        *,
        session_id: str,
    ) -> AgentBoardTaskRun | None:
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            run_row = s.execute(
                sa.update(AgentBoardTaskRunRow)
                .where(
                    AgentBoardTaskRunRow.id == run_id,
                    AgentBoardTaskRunRow.state
                    == AgentBoardTaskRunState.STARTING,
                    AgentBoardTaskRunRow.session_id.is_(None),
                )
                .values(session_id=session_id, updated_at=now)
                .returning(*TASK_RUN_COLUMNS)
            ).first()
            if run_row is None:
                s.commit()
                return None
            run = row_to_task_run(run_row)
            task_update = s.execute(
                sa.update(AgentBoardTaskRow)
                .where(
                    AgentBoardTaskRow.id == run.task_id,
                    AgentBoardTaskRow.project_id == run.project_id,
                    AgentBoardTaskRow.active_run_id == run.id,
                )
                .values(session_id=session_id, updated_at=now)
            )
            if db.rowcount(task_update) == 0:
                s.rollback()
                return None
            s.commit()
        return run

    def update_task_run_workspace(
        self,
        run_id: int,
        *,
        execution_json: str,
    ) -> AgentBoardTaskRun | None:
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            run_row = s.execute(
                sa.update(AgentBoardTaskRunRow)
                .where(
                    AgentBoardTaskRunRow.id == run_id,
                    AgentBoardTaskRunRow.state.in_(
                        [
                            AgentBoardTaskRunState.STARTING,
                            AgentBoardTaskRunState.RUNNING,
                            AgentBoardTaskRunState.STOPPING,
                        ]
                    ),
                )
                .values(execution_json=execution_json, updated_at=now)
                .returning(*TASK_RUN_COLUMNS)
            ).first()
            if run_row is None:
                s.commit()
                return None
            run = row_to_task_run(run_row)
            s.execute(
                sa.update(AgentBoardTaskRow)
                .where(AgentBoardTaskRow.active_run_id == run.id)
                .values(execution_json=execution_json, updated_at=now)
            )
            s.commit()
        return run

    def mark_task_run_running(
        self, run_id: int
    ) -> AgentBoardTaskRun | None:
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            run_row = s.execute(
                sa.update(AgentBoardTaskRunRow)
                .where(
                    AgentBoardTaskRunRow.id == run_id,
                    AgentBoardTaskRunRow.state.in_(
                        [
                            AgentBoardTaskRunState.STARTING,
                            AgentBoardTaskRunState.RUNNING,
                        ]
                    ),
                    AgentBoardTaskRunRow.session_id.is_not(None),
                )
                .values(
                    state=AgentBoardTaskRunState.RUNNING,
                    updated_at=now,
                )
                .returning(*TASK_RUN_COLUMNS)
            ).first()
            if run_row is None:
                s.commit()
                return None
            run = row_to_task_run(run_row)
            task_update = s.execute(
                sa.update(AgentBoardTaskRow)
                .where(
                    AgentBoardTaskRow.id == run.task_id,
                    AgentBoardTaskRow.project_id == run.project_id,
                    AgentBoardTaskRow.active_run_id == run.id,
                    AgentBoardTaskRow.status.in_(
                        [
                            AgentBoardTaskStatus.TODO,
                            AgentBoardTaskStatus.RUNNING,
                        ]
                    ),
                )
                .values(
                    status=AgentBoardTaskStatus.RUNNING,
                    updated_at=now,
                )
            )
            if db.rowcount(task_update) == 0:
                s.rollback()
                return None
            s.commit()
        return run

    def request_task_run_stop(
        self,
        task_id: int,
        project_id: int,
        *,
        requester_session_id: str,
    ) -> tuple[AgentBoardTaskRun, AgentBoardTaskRunState] | None:
        """Atomically fence an active run from further forward transitions."""
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            task_row = s.execute(
                sa.select(AgentBoardTaskRow).where(
                    AgentBoardTaskRow.id == task_id,
                    AgentBoardTaskRow.project_id == project_id,
                    AgentBoardTaskRow.assignee_type == "agent",
                    AgentBoardTaskRow.origin_session_id
                    == requester_session_id,
                )
            ).scalar_one_or_none()
            if task_row is None or task_row.active_run_id is None:
                s.commit()
                return None
            result = _fence_task_run_stop(
                s,
                cast(int, task_row.active_run_id),
                now=now,
            )
            s.commit()
        return result

    def fence_task_run_stop(
        self,
        run_id: int,
    ) -> tuple[AgentBoardTaskRun, AgentBoardTaskRunState] | None:
        """Fence a run by id, with no per-origin authorization.

        For platform teardown, which acts on its own behalf rather than for any
        one origin session — including runs still queued, which have no session
        to fence by yet but must not be allowed to start later.
        """
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            result = _fence_task_run_stop(s, run_id, now=now)
            s.commit()
        return result

    def request_task_run_stop_by_session(
        self,
        session_id: str,
    ) -> tuple[AgentBoardTaskRun, AgentBoardTaskRunState] | None:
        """Fence the active run bound to an authenticated task session."""
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            active_run_id = s.execute(
                sa.select(AgentBoardTaskRunRow.id)
                .join(
                    AgentBoardTaskRow,
                    AgentBoardTaskRow.active_run_id
                    == AgentBoardTaskRunRow.id,
                )
                .where(
                    AgentBoardTaskRow.session_id == session_id,
                    AgentBoardTaskRow.assignee_type == "agent",
                    AgentBoardTaskRunRow.session_id == session_id,
                )
                .order_by(AgentBoardTaskRow.id.desc())
                .limit(1)
            ).scalar_one_or_none()
            if active_run_id is None:
                s.commit()
                return None
            result = _fence_task_run_stop(
                s,
                active_run_id,
                now=now,
            )
            s.commit()
        return result

    def finish_task_run(
        self, run_id: int, *, state: AgentBoardTaskRunState, error: str = "",
    ) -> AgentBoardTaskRun | None:
        with self._lock, self._sessionmaker() as session:
            run = self.finish_task_run_in_transaction(
                session.connection(), run_id, state=state, error=error,
            )
            session.commit()
            return run

    @staticmethod
    def finish_task_run_in_transaction(
        conn: sa.Connection, run_id: int, *, state: AgentBoardTaskRunState,
        error: str = "",
    ) -> AgentBoardTaskRun | None:
        """Write the business result inside the runner waiter's transaction."""
        if not state.is_terminal:
            raise ValueError("task run must finish in a terminal state")
        source_states = (
            [AgentBoardTaskRunState.STOPPING]
            if state == AgentBoardTaskRunState.STOPPED
            else [AgentBoardTaskRunState.STARTING, AgentBoardTaskRunState.RUNNING]
        )
        now = _now_iso()
        row = conn.execute(
            sa.update(AgentBoardTaskRunRow)
            .where(AgentBoardTaskRunRow.id == run_id,
                   AgentBoardTaskRunRow.state.in_(source_states))
            .values(state=state, error=error, updated_at=now, cleaned_at=None)
            .returning(*TASK_RUN_COLUMNS)
        ).first()
        if row is None:
            return None
        run = row_to_task_run(row)
        conn.execute(
            sa.update(AgentBoardTaskRow)
            .where(AgentBoardTaskRow.id == run.task_id,
                   AgentBoardTaskRow.project_id == run.project_id,
                   AgentBoardTaskRow.active_run_id == run.id)
            .values(status=AgentBoardTaskStatus.REVIEW, updated_at=now)
        )
        return run

    def mark_task_run_cleaned(
        self, run_id: int, *, claim: str | None = None,
    ) -> bool:
        """Record that this run's teardown finished.

        ``claim`` is the lease token returned by ``claim_task_run_cleanup``. When
        given, the update only applies while that claim is still the live one:
        a worker whose lease expired and was taken over must not mark the
        successor's work done and hide a real gap. ``None`` means "no claim to
        verify" — used by paths that own the run without having claimed it.

        Conditional on the row still being terminal and not already done, so a
        duplicate cleanup reports "already done" instead of rewriting the
        timestamp.
        """
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            statement = (
                sa.update(AgentBoardTaskRunRow)
                .where(
                    AgentBoardTaskRunRow.id == run_id,
                    AgentBoardTaskRunRow.state.in_(
                        [state.value for state in TERMINAL_TASK_RUN_STATES]
                    ),
                    AgentBoardTaskRunRow.cleanup_state
                    != AgentBoardRunCleanupState.DONE.value,
                )
                .values(
                    cleaned_at=now,
                    cleanup_state=AgentBoardRunCleanupState.DONE.value,
                    cleanup_lease_until=None,
                )
            )
            if claim is not None:
                statement = statement.where(
                    AgentBoardTaskRunRow.cleanup_lease_until == claim,
                )
            result = s.execute(statement)
            s.commit()
        return db.rowcount(result) > 0

    def claim_task_run_cleanup(
        self, run_id: int, *, lease_seconds: int,
    ) -> tuple[AgentBoardTaskRun, str] | None:
        """Take ownership of a due teardown, or report that it is not free.

        Cleanup is destructive and must not run twice for one run, but it also
        must be resumable when its owner dies. So it is claimed the same way
        settlement is: a conditional update that matches only a row that is free
        to take — pending, or running with an expired lease.

        Returns the claimed run and the lease token. The token is what makes the
        claim reclaimable safely: a worker that outlives its lease must fail its
        release and completion, or it would overwrite the state of the process
        that took over. ``cleanup_attempts`` counts the takes, which is what the
        retry policy reads.
        """
        now = datetime.now(timezone.utc)
        now_iso = now.isoformat()
        lease_until = (now + timedelta(seconds=lease_seconds)).isoformat()
        with self._lock, self._sessionmaker() as s:
            row = s.execute(
                sa.update(AgentBoardTaskRunRow)
                .where(
                    AgentBoardTaskRunRow.id == run_id,
                    AgentBoardTaskRunRow.state.in_(
                        [state.value for state in TERMINAL_TASK_RUN_STATES]
                    ),
                    sa.or_(
                        AgentBoardTaskRunRow.cleanup_state.in_([
                            AgentBoardRunCleanupState.PENDING.value,
                            AgentBoardRunCleanupState.BLOCKED.value,
                        ]),
                        sa.and_(
                            AgentBoardTaskRunRow.cleanup_state
                            == AgentBoardRunCleanupState.RUNNING.value,
                            sa.or_(
                                AgentBoardTaskRunRow.cleanup_lease_until.is_(None),
                                AgentBoardTaskRunRow.cleanup_lease_until < now_iso,
                            ),
                        ),
                    ),
                )
                .values(
                    cleanup_state=AgentBoardRunCleanupState.RUNNING.value,
                    cleanup_lease_until=lease_until,
                    cleanup_attempts=AgentBoardTaskRunRow.cleanup_attempts + 1,
                )
                .returning(*TASK_RUN_COLUMNS)
            ).first()
            s.commit()
        if row is None:
            return None
        return row_to_task_run(row), lease_until

    def release_task_run_cleanup(
        self, run_id: int, *, state: AgentBoardRunCleanupState,
        claim: str | None = None,
    ) -> bool:
        """Hand a claimed teardown back in the given state.

        ``PENDING`` means "try again later" (the attempt failed), ``BLOCKED``
        means "never run this" (the session moved on), ``DONE`` means finished —
        that one goes through ``mark_task_run_cleaned`` so the timestamp is
        written with it.

        Only a row still in ``running`` is released, so a live worker cannot
        overwrite a state another worker already decided. With ``claim``, only
        the worker that holds that lease may release it.
        """
        with self._lock, self._sessionmaker() as s:
            statement = (
                sa.update(AgentBoardTaskRunRow)
                .where(
                    AgentBoardTaskRunRow.id == run_id,
                    AgentBoardTaskRunRow.cleanup_state
                    == AgentBoardRunCleanupState.RUNNING.value,
                )
                .values(
                    cleanup_state=state.value,
                    cleanup_lease_until=None,
                )
            )
            if claim is not None:
                statement = statement.where(
                    AgentBoardTaskRunRow.cleanup_lease_until == claim,
                )
            result = s.execute(statement)
            s.commit()
        return db.rowcount(result) > 0

    def begin_task_run_cleanup(
        self, run_id: int, *, lease_seconds: int = 180,
    ) -> str | None:
        """Claim a run for a teardown this process is about to run.

        Returns the lease token, or None when someone else already owns the
        teardown — in which case this process must not do the work. Adopting the
        other worker's token would let both run: they would stop the session and
        delete the workspace at the same time, and either could publish the final
        state.

        Unlike the scan, the live settlement path does not need the run to still
        be due: it just settled the run itself, so in the normal case the claim
        here is the first one.
        """
        claimed = self.claim_task_run_cleanup(run_id, lease_seconds=lease_seconds)
        return claimed[1] if claimed is not None else None

    def list_runs_awaiting_cleanup(self) -> list[AgentBoardTaskRun]:
        """Terminal runs whose teardown is due.

        ``pending`` is the normal case. ``running`` with an expired lease is a
        process that died mid-teardown — the work is still owed, so it is due as
        well. Legacy ``blocked`` runs go through the ownership fence again.
        """
        now_iso = _now_iso()
        with self._lock, self._sessionmaker() as s:
            rows = s.execute(
                sa.select(*TASK_RUN_COLUMNS)
                .where(
                    AgentBoardTaskRunRow.state.in_(
                        [state.value for state in TERMINAL_TASK_RUN_STATES]
                    ),
                    sa.or_(
                        AgentBoardTaskRunRow.cleanup_state.in_([
                            AgentBoardRunCleanupState.PENDING.value,
                            AgentBoardRunCleanupState.BLOCKED.value,
                        ]),
                        sa.and_(
                            AgentBoardTaskRunRow.cleanup_state
                            == AgentBoardRunCleanupState.RUNNING.value,
                            sa.or_(
                                AgentBoardTaskRunRow.cleanup_lease_until.is_(None),
                                AgentBoardTaskRunRow.cleanup_lease_until < now_iso,
                            ),
                        ),
                    ),
                )
                .order_by(AgentBoardTaskRunRow.id.asc())
            ).all()
        return [row_to_task_run(row) for row in rows]

    def reset_starting_task_run(self, run_id: int) -> AgentBoardTaskRun | None:
        """Return a crashed pre-session claim to the durable queue."""
        with self._lock, self._sessionmaker() as s:
            row = s.execute(
                sa.update(AgentBoardTaskRunRow)
                .where(
                    AgentBoardTaskRunRow.id == run_id,
                    AgentBoardTaskRunRow.state
                    == AgentBoardTaskRunState.STARTING,
                    AgentBoardTaskRunRow.session_id.is_(None),
                )
                .values(
                    state=AgentBoardTaskRunState.QUEUED,
                    updated_at=_now_iso(),
                )
                .returning(*TASK_RUN_COLUMNS)
            ).first()
            s.commit()
        return row_to_task_run(row) if row else None
