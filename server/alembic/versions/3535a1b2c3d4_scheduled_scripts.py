"""Add sandbox script schedules and retire prompt-only schedules."""

import sqlalchemy as sa
from alembic import op

revision = "3535a1b2c3d4"
down_revision = "a6b7c8d9e013"
branch_labels = None
depends_on = None


def upgrade() -> None:
    inspector = sa.inspect(op.get_bind())
    # Current SQLite bootstrap no longer creates the retired schedule tables.
    if not {"scheduled_tasks", "scheduled_task_runs"} & set(inspector.get_table_names()):
        return
    task_columns = {column["name"] for column in inspector.get_columns("scheduled_tasks")}
    run_columns = {column["name"] for column in inspector.get_columns("scheduled_task_runs")}
    for column in (
        sa.Column("script", sa.Text(), nullable=True),
        sa.Column("description", sa.Text(), nullable=False, server_default=""),
        sa.Column("workdir", sa.Text(), nullable=False, server_default="/root"),
        sa.Column("binding_json", sa.Text(), nullable=True),
        sa.Column("deleted", sa.Boolean(), nullable=False, server_default=sa.false()),
    ):
        if column.name not in task_columns:
            op.add_column("scheduled_tasks", column)
    # Alembic owns this one-time shared write. Only retire rows that still run.
    op.execute(sa.text("UPDATE scheduled_tasks SET enabled=false,next_run_at=NULL WHERE enabled=true AND script IS NULL"))
    for column in (
        sa.Column("script_output", sa.Text(), nullable=False, server_default=""),
        sa.Column("exit_code", sa.Integer(), nullable=True),
        sa.Column("script_error", sa.Text(), nullable=True),
        sa.Column("awakened", sa.Boolean(), nullable=False, server_default=sa.false()),
    ):
        if column.name not in run_columns:
            op.add_column("scheduled_task_runs", column)
    if "scheduled_task_sessions" not in inspector.get_table_names():
        op.create_table(
            "scheduled_task_sessions",
            sa.Column("session_id", sa.Text(), sa.ForeignKey("sessions.id", ondelete="CASCADE"), primary_key=True),
            sa.Column("task_id", sa.Text(), nullable=False),
            sa.Column("context_json", sa.Text(), nullable=False),
        )
    op.execute(sa.text("""
        INSERT INTO scheduled_task_sessions(session_id,task_id,context_json)
        SELECT r.session_id,r.task_id,'{}' FROM scheduled_task_runs r
        JOIN sessions s ON s.id=r.session_id
        WHERE r.session_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM scheduled_task_sessions st WHERE st.session_id=r.session_id)
        GROUP BY r.session_id,r.task_id
    """))



def downgrade() -> None:
    op.drop_table("scheduled_task_sessions")
    for name in ("awakened", "script_error", "exit_code", "script_output"):
        op.drop_column("scheduled_task_runs", name)
    for name in ("deleted", "binding_json", "workdir", "description", "script"):
        op.drop_column("scheduled_tasks", name)
