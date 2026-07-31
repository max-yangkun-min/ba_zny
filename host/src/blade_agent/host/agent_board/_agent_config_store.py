"""Per-project agent-config access, split out of ``store.py``.

Mixed into ``AgentBoardStore``; relies on the host store providing
``self._lock`` and ``self._sessionmaker``. Self-contained (own ``_now_iso`` /
column tuple / row mapper) to avoid a circular import with ``store``.
"""

from __future__ import annotations

from datetime import datetime, timezone

import sqlalchemy as sa
from sqlalchemy.orm import Session

from .. import db
from ..db_models import AgentBoardAgentConfig as AgentBoardAgentConfigRow
from .models import AgentBoardAgentConfig


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


_AGENT_CONFIG_COLUMNS = (
    AgentBoardAgentConfigRow.id,
    AgentBoardAgentConfigRow.project_id,
    AgentBoardAgentConfigRow.agent_key,
    AgentBoardAgentConfigRow.alias,
    AgentBoardAgentConfigRow.solution_id,
    AgentBoardAgentConfigRow.biz_role_id,
    AgentBoardAgentConfigRow.sort_order,
    AgentBoardAgentConfigRow.created_at,
    AgentBoardAgentConfigRow.updated_at,
)

_DEFAULT_AGENTS = [
    ("default", "默认智能体", "app-dev", "default", 0),
]


def _row_to_agent_config(row) -> AgentBoardAgentConfig:  # noqa: ANN001
    return AgentBoardAgentConfig(
        id=row[0],
        project_id=row[1],
        agent_key=row[2],
        alias=row[3],
        solution_id=row[4],
        biz_role_id=row[5],
        sort_order=row[6],
        created_at=row[7],
        updated_at=row[8],
    )


class AgentConfigStoreMixin:
    """Seed / list / add / update / get / delete per-project agent configs."""

    def seed_default_agents(
        self, project_id: int, s: Session
    ) -> list[AgentBoardAgentConfig]:
        now = _now_iso()
        configs: list[AgentBoardAgentConfig] = []
        for agent_key, alias, solution_id, biz_role_id, sort_order in _DEFAULT_AGENTS:
            stmt = (
                db.dialect_insert(s)(AgentBoardAgentConfigRow)
                .values(
                    project_id=project_id,
                    agent_key=agent_key,
                    alias=alias,
                    solution_id=solution_id,
                    biz_role_id=biz_role_id,
                    sort_order=sort_order,
                    created_at=now,
                    updated_at=now,
                )
                .on_conflict_do_nothing(index_elements=["project_id", "agent_key"])
                .returning(*_AGENT_CONFIG_COLUMNS)
            )
            row = s.execute(stmt).first()
            if row is not None:
                configs.append(_row_to_agent_config(row))
        self._upgrade_default_agent_config(project_id, s)
        return configs

    def _upgrade_default_agent_config(self, project_id: int, s: Session) -> None:
        now = _now_iso()
        s.execute(
            sa.update(AgentBoardAgentConfigRow)
            .where(
                AgentBoardAgentConfigRow.project_id == project_id,
                AgentBoardAgentConfigRow.agent_key == "default",
                sa.or_(
                    AgentBoardAgentConfigRow.solution_id.is_(None),
                    AgentBoardAgentConfigRow.solution_id == "",
                ),
                sa.or_(
                    AgentBoardAgentConfigRow.biz_role_id.is_(None),
                    AgentBoardAgentConfigRow.biz_role_id == "",
                ),
            )
            .values(solution_id="app-dev", biz_role_id="default", updated_at=now)
        )

    def list_agent_configs(self, project_id: int) -> list[AgentBoardAgentConfig]:
        # 带懒种子写副作用的"读"方法：按写方法对待（保留锁 + 可写事务）。
        with self._lock, self._sessionmaker() as s:
            self._upgrade_default_agent_config(project_id, s)
            rows = s.execute(
                sa.select(*_AGENT_CONFIG_COLUMNS)
                .where(AgentBoardAgentConfigRow.project_id == project_id)
                .order_by(
                    AgentBoardAgentConfigRow.sort_order.asc(),
                    AgentBoardAgentConfigRow.id.asc(),
                )
            ).all()
            if rows:
                s.commit()
                return [_row_to_agent_config(r) for r in rows]
            # Lazy seed for existing projects
            configs = self.seed_default_agents(project_id, s)
            s.commit()
            return configs

    def add_agent_config(
        self,
        project_id: int,
        agent_key: str,
        alias: str,
        solution_id: str = "",
        biz_role_id: str = "",
        sort_order: int = 0,
    ) -> AgentBoardAgentConfig:
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            row = s.execute(
                sa.insert(AgentBoardAgentConfigRow)
                .values(
                    project_id=project_id,
                    agent_key=agent_key,
                    alias=alias,
                    solution_id=solution_id,
                    biz_role_id=biz_role_id,
                    sort_order=sort_order,
                    created_at=now,
                    updated_at=now,
                )
                .returning(*_AGENT_CONFIG_COLUMNS)
            ).first()
            s.commit()
        assert row is not None
        return _row_to_agent_config(row)

    def update_agent_config(
        self,
        config_id: int,
        project_id: int,
        *,
        alias: str | None = None,
        agent_key: str | None = None,
        solution_id: str | None = None,
        biz_role_id: str | None = None,
        sort_order: int | None = None,
    ) -> AgentBoardAgentConfig | None:
        values: dict[str, str | int] = {}
        if alias is not None:
            values["alias"] = alias
        if agent_key is not None:
            values["agent_key"] = agent_key
        if solution_id is not None:
            values["solution_id"] = solution_id
        if biz_role_id is not None:
            values["biz_role_id"] = biz_role_id
        if sort_order is not None:
            values["sort_order"] = sort_order
        if not values:
            return self.get_agent_config(config_id, project_id)
        values["updated_at"] = _now_iso()
        with self._lock, self._sessionmaker() as s:
            s.execute(
                sa.update(AgentBoardAgentConfigRow)
                .where(
                    AgentBoardAgentConfigRow.id == config_id,
                    AgentBoardAgentConfigRow.project_id == project_id,
                )
                .values(**values)
            )
            row = s.execute(
                sa.select(*_AGENT_CONFIG_COLUMNS).where(
                    AgentBoardAgentConfigRow.id == config_id,
                    AgentBoardAgentConfigRow.project_id == project_id,
                )
            ).first()
            s.commit()
        return _row_to_agent_config(row) if row else None

    def get_agent_config(
        self, config_id: int, project_id: int
    ) -> AgentBoardAgentConfig | None:
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(*_AGENT_CONFIG_COLUMNS).where(
                    AgentBoardAgentConfigRow.id == config_id,
                    AgentBoardAgentConfigRow.project_id == project_id,
                )
            ).first()
        return _row_to_agent_config(row) if row else None

    def delete_agent_config(self, config_id: int, project_id: int) -> bool:
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.delete(AgentBoardAgentConfigRow).where(
                    AgentBoardAgentConfigRow.id == config_id,
                    AgentBoardAgentConfigRow.project_id == project_id,
                )
            )
            s.commit()
        return db.rowcount(result) > 0
