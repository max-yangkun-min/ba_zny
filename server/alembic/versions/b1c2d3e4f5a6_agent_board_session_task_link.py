"""Record the board task and originating conversation on each session link."""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op


revision: str = "b1c2d3e4f5a6"
down_revision: str | None = "c4d5e6f7a8b9"
branch_labels: str | None = None
depends_on: str | None = None


# 老库里的看板会话没有这两列，只能从任务和运行记录倒推一次。任务这头只留得住
# 最新一次运行的会话，历史会话得靠运行记录；被人工接管替换掉的会话两头都查不到，
# 保持空值，表现和加这个字段之前一样。
_BACKFILL_FROM_TASK = """
UPDATE agent_board_session
SET board_task_id = (
        SELECT t.id FROM agent_board_task t
        WHERE t.session_id = agent_board_session.session_id
        ORDER BY t.id DESC LIMIT 1
    ),
    board_task_origin_session_id = (
        SELECT t.origin_session_id FROM agent_board_task t
        WHERE t.session_id = agent_board_session.session_id
        ORDER BY t.id DESC LIMIT 1
    )
WHERE board_task_id IS NULL
  AND EXISTS (
        SELECT 1 FROM agent_board_task t
        WHERE t.session_id = agent_board_session.session_id
  )
"""

_BACKFILL_FROM_RUN = """
UPDATE agent_board_session
SET board_task_id = (
        SELECT r.task_id FROM agent_board_task_run r
        WHERE r.session_id = agent_board_session.session_id
        ORDER BY r.id DESC LIMIT 1
    ),
    board_task_origin_session_id = (
        SELECT r.origin_session_id FROM agent_board_task_run r
        WHERE r.session_id = agent_board_session.session_id
        ORDER BY r.id DESC LIMIT 1
    )
WHERE board_task_id IS NULL
  AND EXISTS (
        SELECT 1 FROM agent_board_task_run r
        WHERE r.session_id = agent_board_session.session_id
  )
"""


def upgrade() -> None:
    op.add_column(
        "agent_board_session",
        sa.Column("board_task_id", sa.Integer(), nullable=True),
    )
    op.add_column(
        "agent_board_session",
        sa.Column(
            "board_task_origin_session_id", sa.Text(), nullable=True
        ),
    )
    conn = op.get_bind()
    conn.exec_driver_sql(_BACKFILL_FROM_TASK)
    conn.exec_driver_sql(_BACKFILL_FROM_RUN)


def downgrade() -> None:
    op.drop_column("agent_board_session", "board_task_origin_session_id")
    op.drop_column("agent_board_session", "board_task_id")
