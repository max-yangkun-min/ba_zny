"""Add durable execution generations for Agent Board tasks."""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op


revision: str = "a9c0d1e2f3a4"
down_revision: str | None = "f8b9c0d1e2f3"
branch_labels: str | None = None
depends_on: str | None = None


def upgrade() -> None:
    op.create_table(
        "agent_board_task_run",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("project_id", sa.Integer(), nullable=False),
        sa.Column("task_id", sa.Integer(), nullable=False),
        sa.Column("generation", sa.Integer(), nullable=False),
        sa.Column(
            "state",
            sa.Text(),
            nullable=False,
            server_default="queued",
        ),
        sa.Column(
            "instruction",
            sa.Text(),
            nullable=False,
            server_default="",
        ),
        sa.Column("session_id", sa.Text(), nullable=True),
        sa.Column(
            "solution_id",
            sa.Text(),
            nullable=False,
            server_default="",
        ),
        sa.Column(
            "biz_role_id",
            sa.Text(),
            nullable=False,
            server_default="",
        ),
        sa.Column("origin_session_id", sa.Text(), nullable=True),
        sa.Column(
            "execution_json",
            sa.Text(),
            nullable=False,
            server_default="{}",
        ),
        sa.Column(
            "error",
            sa.Text(),
            nullable=False,
            server_default="",
        ),
        sa.Column("created_at", sa.Text(), nullable=False),
        sa.Column("updated_at", sa.Text(), nullable=False),
        sa.ForeignKeyConstraint(
            ["project_id"],
            ["agent_board_project.id"],
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["task_id"],
            ["agent_board_task.id"],
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint(
            "task_id",
            "generation",
            name="uq_agent_board_task_run_generation",
        ),
    )
    op.create_index(
        "idx_agent_board_task_run_state",
        "agent_board_task_run",
        ["state", "updated_at"],
    )
    op.add_column(
        "agent_board_task",
        sa.Column(
            "active_run_id",
            sa.Integer(),
            nullable=True,
        ),
    )
    with op.batch_alter_table(
        "agent_board_task_event",
        naming_convention={
            "fk": "fk_%(table_name)s_%(column_0_name)s_%(referred_table_name)s"
        },
    ) as batch:
        batch.add_column(
            sa.Column(
                "run_id",
                sa.Integer(),
                sa.ForeignKey(
                    "agent_board_task_run.id",
                    name="fk_agent_board_task_event_run_id"
                    if op.get_bind().dialect.name == "sqlite"
                    else None,
                    ondelete="CASCADE",
                ),
                nullable=True,
            ),
        )


def downgrade() -> None:
    op.drop_column("agent_board_task_event", "run_id")
    op.drop_column("agent_board_task", "active_run_id")
    op.drop_index(
        "idx_agent_board_task_run_state",
        table_name="agent_board_task_run",
    )
    op.drop_table("agent_board_task_run")
