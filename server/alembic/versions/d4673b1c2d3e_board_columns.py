"""Normalize persisted board columns.

Revision ID: d4673b1c2d3e
Revises: d4673a1b2c3d
"""
from alembic import op

revision = "d4673b1c2d3e"
down_revision = "d4673a1b2c3d"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        UPDATE agent_board_task SET status = CASE
            WHEN status IN ('unassigned', 'not_started') THEN 'todo'
            WHEN status = 'in_progress' THEN 'running'
            WHEN status IN ('review', 'in_review') THEN 'ended'
            WHEN status IN ('done', 'completed', 'archived') THEN 'archive'
            ELSE status END
        WHERE status IN ('unassigned', 'not_started', 'in_progress', 'review',
                         'in_review', 'done', 'completed', 'archived')
    """)


def downgrade() -> None:
    op.execute("UPDATE agent_board_task SET status = 'review' WHERE status = 'ended'")
