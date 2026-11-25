"""Add optional sandbox script checks while preserving prompt schedules."""

import sqlalchemy as sa
from alembic import op

revision = "3535a1b2c3d4"
down_revision = "a6b7c8d9e013"
branch_labels = None
depends_on = None


def upgrade() -> None:
    inspector = sa.inspect(op.get_bind())
    tables = set(inspector.get_table_names())
    for table, additions in (
        ("scheduled_tasks", (
            sa.Column("script", sa.Text(), nullable=True),
            sa.Column("description", sa.Text(), nullable=False, server_default=""),
            sa.Column("workdir", sa.Text(), nullable=False, server_default="/root"),
            sa.Column("binding_json", sa.Text(), nullable=True),
            sa.Column("deleted", sa.Boolean(), nullable=False, server_default=sa.false()),
        )),
        ("scheduled_task_runs", (
            sa.Column("script_output", sa.Text(), nullable=False, server_default=""),
            sa.Column("exit_code", sa.Integer(), nullable=True),
            sa.Column("script_error", sa.Text(), nullable=True),
            sa.Column("awakened", sa.Boolean(), nullable=False, server_default=sa.false()),
        )),
    ):
        if table in tables:
            columns = {column["name"] for column in inspector.get_columns(table)}
            for column in additions:
                if column.name not in columns:
                    op.add_column(table, column)
    if not {"scheduled_tasks", "scheduled_task_runs"} & tables:
        return
    if "scheduled_task_sessions" not in tables:
        op.create_table(
            "scheduled_task_sessions",
            sa.Column("session_id", sa.Text(), sa.ForeignKey("sessions.id", ondelete="CASCADE"), primary_key=True),
            sa.Column("task_id", sa.Text(), nullable=False),
            sa.Column("context_json", sa.Text(), nullable=False),
        )
    if "scheduled_task_runs" not in tables:
        return
    # A session has one context. Use its most recent scheduled run, with
    # the run ID as a stable tie-breaker, and keep any existing context.
    op.execute(sa.text("""
        INSERT INTO scheduled_task_sessions(session_id,task_id,context_json)
        SELECT ranked.session_id,ranked.task_id,'{}' FROM (
            SELECT r.session_id,r.task_id,
                   ROW_NUMBER() OVER (
                       PARTITION BY r.session_id ORDER BY r.triggered_at DESC, r.id DESC
                   ) AS run_rank
            FROM scheduled_task_runs r JOIN sessions s ON s.id=r.session_id
        ) ranked
        WHERE ranked.run_rank=1 AND NOT EXISTS (
            SELECT 1 FROM scheduled_task_sessions st WHERE st.session_id=ranked.session_id
        )
    """))


def downgrade() -> None:
    op.drop_table("scheduled_task_sessions")
    for name in ("awakened", "script_error", "exit_code", "script_output"):
        op.drop_column("scheduled_task_runs", name)
    for name in ("deleted", "binding_json", "workdir", "description", "script"):
        op.drop_column("scheduled_tasks", name)
