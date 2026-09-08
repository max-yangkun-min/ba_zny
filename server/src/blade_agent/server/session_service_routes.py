"""Session-to-Blade-Agent service routing for direct multi-instance deployments."""

from __future__ import annotations

import logging
import os
import re
from collections.abc import Collection
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlparse

import sqlalchemy as sa
from sqlalchemy.orm import Session, sessionmaker

from blade_agent.host import db
from blade_agent.host.db_models import (
    AgentBoardTaskRun as AgentBoardTaskRunRow,
)
from blade_agent.host.db_models import (
    SessionRow,
    SessionRuntimeRow,
    SessionServiceRoute,
)
from blade_agent.host.agent_board.models import AgentBoardTaskRunState
from blade_agent.host.sessions import SessionStatus

logger = logging.getLogger(__name__)

_SESSION_PATH_RES = (
    re.compile(r"^/api/sessions/([^/?#]+)(?:/|$)"),
    re.compile(r"^/api/browser-extension/sessions/([^/?#]+)(?:/|$)"),
)


@dataclass(frozen=True, slots=True)
class SessionRouteTarget:
    session_id: str
    service_url: str


def current_service_url_from_env() -> str | None:
    """Return this BA service URL from env, or None when routing is disabled."""

    explicit = os.environ.get("BLADE_AGENT_SERVICE_URL", "").strip()
    if explicit:
        return _normalize_service_url(explicit)
    return None


def extract_session_id_from_path(path: str) -> str | None:
    for pattern in _SESSION_PATH_RES:
        match = pattern.match(path)
        if match is None:
            continue
        session_id = match.group(1).strip()
        return session_id or None
    return None


class SessionServiceRouteStore:
    def __init__(self, db_path: str | Path) -> None:
        self._sessionmaker: sessionmaker[Session] = db.get_sessionmaker(db_path)

    def bind(self, session_id: str, service_url: str) -> None:
        service_url = _normalize_service_url(service_url)
        now = datetime.now(timezone.utc).isoformat()
        with self._sessionmaker() as session:
            insert = db.dialect_insert(session)(SessionServiceRoute).values(
                session_id=session_id,
                service_url=service_url,
                created_at=now,
                updated_at=now,
            )
            stmt = insert.on_conflict_do_update(
                index_elements=["session_id"],
                set_={"service_url": service_url, "updated_at": now},
            )
            session.execute(stmt)
            session.commit()

    def target_for_session(self, session_id: str) -> SessionRouteTarget | None:
        with self._sessionmaker() as session:
            row = session.get(SessionServiceRoute, session_id)
            if row is None:
                return None
            return SessionRouteTarget(
                session_id=str(row.session_id),
                service_url=str(row.service_url),
            )

    def interrupt_stale_local_chats(
        self,
        *,
        service_url: str | None,
        active_session_ids: Collection[str] = (),
    ) -> int:
        """Atomically settle stale sandbox chats left running by an old process.

        With direct multi-instance routing enabled, only sessions explicitly
        owned by this service are eligible. Daemon/native runs and agent board
        task runs have their own startup recovery paths and must remain
        untouched.
        """
        active_ids = tuple(dict.fromkeys(active_session_ids))
        conditions = [
            SessionRow.status == SessionStatus.RUNNING.value,
            sa.or_(SessionRow.is_headless.is_(False), SessionRow.is_headless.is_(None)),
            # is_headless 曾经足以代表"有自己的恢复路径"，现在不够了：专业设计
            # 任务也是看板派的智能体执行，但它以前台身份建会话（要进左侧对话
            # 列表）。按 task_run 认才准——人工接管的看板会话没有 run，它就是
            # 普通交互会话，仍该被结算。
            #
            # 只豁免还没跑完的 run。run 终结之后那条 task_run 行会一直留着，而
            # 专业设计的会话交付后还能继续在工作台里聊——那些轮次没有 run，
            # recover_task_runs 只捞未终结的 run 也管不着它们，无条件豁免会让
            # 进程重启后的会话永远卡在 running，没有任何人来收尾。
            ~sa.exists(
                sa.select(1).where(
                    AgentBoardTaskRunRow.session_id == SessionRow.id,
                    AgentBoardTaskRunRow.state.in_(_NONTERMINAL_TASK_RUN_STATES),
                )
            ),
            ~sa.exists(
                sa.select(1).where(
                    SessionRuntimeRow.session_id == SessionRow.id,
                    SessionRuntimeRow.runtime_type != "sandbox",
                )
            ),
        ]
        if service_url is not None:
            normalized_service_url = _normalize_service_url(service_url)
            conditions.append(
                sa.exists(
                    sa.select(1).where(
                        SessionServiceRoute.session_id == SessionRow.id,
                        SessionServiceRoute.service_url == normalized_service_url,
                    )
                )
            )
        if active_ids:
            conditions.append(~SessionRow.id.in_(active_ids))

        now = datetime.now(timezone.utc).isoformat()
        with self._sessionmaker() as session:
            result = session.execute(
                sa.update(SessionRow)
                .where(*conditions)
                .values(
                    status=SessionStatus.INTERRUPTED.value,
                    updated_at=now,
                    feedback_eligible_entry_id=None,
                )
            )
            session.commit()
        return db.rowcount(result)


# 未终结的看板 run 状态：这些 run 由 recover_task_runs 在启动时接管。
_NONTERMINAL_TASK_RUN_STATES = tuple(
    state.value for state in AgentBoardTaskRunState if not state.is_terminal
)


def _normalize_service_url(value: str) -> str:
    raw = value.strip().rstrip("/")
    if not raw:
        raise ValueError("service url is empty")
    if "://" not in raw:
        raw = f"http://{raw}"
    parsed = urlparse(raw)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise ValueError(f"invalid service url: {value!r}")
    return raw
