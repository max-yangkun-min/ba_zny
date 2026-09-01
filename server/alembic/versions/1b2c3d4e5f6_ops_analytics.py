"""operations analytics storage"""

from alembic import op
import sqlalchemy as sa

revision = "1b2c3d4e5f6"
down_revision = "0a1b2c3d4e5f"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "ops_batch",
        sa.Column("id", sa.Text(), primary_key=True),
        sa.Column("trigger_type", sa.Text(), nullable=False),
        sa.Column("started_at", sa.Text(), nullable=False),
        sa.Column("finished_at", sa.Text()),
        sa.Column("session_count", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("status", sa.Text(), nullable=False, server_default="running"),
        sa.Column("error", sa.Text()), sa.Column("ba_version", sa.Text()),
        sa.Column("sandbox_version", sa.Text()), sa.Column("owner", sa.Text(), nullable=False),
        sa.Column("heartbeat_at", sa.Text(), nullable=False),
        sa.Column("lease_expires_at", sa.Text(), nullable=False),
        sa.Column("lease_key", sa.Text()), sa.Column("result_yaml", sa.Text()),
        sa.Column("parse_error", sa.Text()),
        sa.UniqueConstraint("lease_key", name="uq_ops_batch_lease_key"),
    )
    op.create_index("idx_ops_batch_status_started", "ops_batch", ["status", "started_at"])
    op.create_table(
        "ops_session_analysis",
        sa.Column("batch_id", sa.Text(), sa.ForeignKey("ops_batch.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("session_id", sa.Text(), primary_key=True),
        sa.Column("task_labels_json", sa.Text(), nullable=False, server_default="[]"),
        sa.Column("capabilities_json", sa.Text(), nullable=False, server_default="[]"),
        sa.Column("detour", sa.Boolean()), sa.Column("stuck_at", sa.Text()),
        sa.Column("inspected", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("issue_fields_json", sa.Text(), nullable=False, server_default="{}"),
    )
    op.create_table(
        "ops_tag", sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("name", sa.Text(), nullable=False), sa.Column("type", sa.Text(), nullable=False),
        sa.Column("description", sa.Text(), nullable=False, server_default=""),
        sa.Column("source", sa.Text(), nullable=False, server_default="agent"),
        sa.UniqueConstraint("name", name="uq_ops_tag_name"),
    )
    op.create_table(
        "ops_session_tag",
        sa.Column("batch_id", sa.Text(), sa.ForeignKey("ops_batch.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("session_id", sa.Text(), primary_key=True),
        sa.Column("tag_id", sa.Integer(), sa.ForeignKey("ops_tag.id", ondelete="CASCADE"), primary_key=True),
    )
    op.create_table(
        "ops_issue", sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("batch_id", sa.Text(), sa.ForeignKey("ops_batch.id", ondelete="CASCADE"), nullable=False),
        sa.Column("tag_id", sa.Integer(), sa.ForeignKey("ops_tag.id", ondelete="SET NULL")),
        sa.Column("description", sa.Text(), nullable=False, server_default=""),
        sa.Column("root_cause", sa.Text(), nullable=False, server_default=""),
        sa.Column("verification", sa.Text(), nullable=False, server_default=""),
        sa.Column("impact_count", sa.Integer(), nullable=False, server_default="0"),
    )
    op.create_table(
        "ops_issue_session",
        sa.Column("issue_id", sa.Integer(), sa.ForeignKey("ops_issue.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("session_id", sa.Text(), primary_key=True),
    )
    op.create_table(
        "ops_failure_event", sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("batch_id", sa.Text(), sa.ForeignKey("ops_batch.id", ondelete="CASCADE"), nullable=False),
        sa.Column("session_id", sa.Text(), nullable=False), sa.Column("occurred_at", sa.Text()),
        sa.Column("command", sa.Text(), nullable=False, server_default=""),
        sa.Column("exit_code", sa.Integer()), sa.Column("error_summary", sa.Text(), nullable=False, server_default=""),
    )
    op.create_index("idx_ops_failure_event_batch_session", "ops_failure_event", ["batch_id", "session_id"])
    op.create_table(
        "ops_settings", sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("auto_enabled", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("run_at_utc", sa.Text(), nullable=False, server_default="19:00"),
    )


def downgrade() -> None:
    for name in ("ops_settings", "ops_failure_event", "ops_issue_session", "ops_issue", "ops_session_tag", "ops_tag", "ops_session_analysis", "ops_batch"):
        op.drop_table(name)
