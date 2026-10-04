"""Align the four frozen SQLite rebuilds and remove the retired daemon key."""

import sqlalchemy as sa
from alembic import op

revision = "c4e7a0b3d625"
down_revision = "b3d6f9a2c514"
branch_labels = None
depends_on = None


def _tables():
    metadata = sa.MetaData()

    sa.Table(
        "sandbox_port_pool",
        metadata,
        sa.Column("host_id", sa.Text(), nullable=False, primary_key=True),
        sa.Column("host_port", sa.Integer(), nullable=False, primary_key=True),
        sa.Column("user_id", sa.Text(), nullable=True, primary_key=False),
        sa.Column("allocated_at", sa.Float(), nullable=True, primary_key=False),
        sa.Column("released_at", sa.Float(), nullable=True, primary_key=False),
        sa.Index("idx_sandbox_port_user", "host_id", "user_id", unique=False),
    )
    sa.Table(
        "app_dev_port_lease",
        metadata,
        sa.Column("id", sa.Integer(), nullable=False, primary_key=True),
        sa.Column("host_id", sa.Text(), nullable=False, primary_key=False),
        sa.Column("scope_kind", sa.Text(), nullable=False, primary_key=False),
        sa.Column("scope_id", sa.Text(), nullable=False, primary_key=False),
        sa.Column("runtime_user_id", sa.Text(), nullable=False, primary_key=False),
        sa.Column("host_port", sa.Integer(), nullable=False, primary_key=False),
        sa.Column("preview_path", sa.Text(), nullable=True, primary_key=False),
        sa.Column("acquired_at", sa.Text(), nullable=False, primary_key=False),
        sa.Column("last_active_at", sa.Text(), nullable=True, primary_key=False),
        sa.Column("last_command", sa.Text(), nullable=True, primary_key=False),
        sa.Column("created_at", sa.Text(), nullable=False, primary_key=False),
        sa.Column("updated_at", sa.Text(), nullable=False, primary_key=False),
        sa.UniqueConstraint(
            "host_id", "runtime_user_id", "host_port", name="uq_app_dev_port_lease_port"
        ),
        sa.Index(
            "idx_app_dev_port_lease_scope",
            "scope_kind",
            "scope_id",
            "runtime_user_id",
            unique=False,
        ),
    )
    sa.Table(
        "llm_payloads",
        metadata,
        sa.Column("id", sa.Text(), nullable=False, primary_key=True),
        sa.Column("session_id", sa.Text(), nullable=False, primary_key=False),
        sa.Column(
            "loop_name",
            sa.Text(),
            nullable=False,
            primary_key=False,
            server_default="root",
        ),
        sa.Column("chat_run_id", sa.Text(), nullable=True, primary_key=False),
        sa.Column("seq", sa.Integer(), nullable=False, primary_key=False),
        sa.Column("model", sa.Text(), nullable=False, primary_key=False),
        sa.Column("request_body_json", sa.Text(), nullable=True, primary_key=False),
        sa.Column("message_count", sa.Integer(), nullable=True, primary_key=False),
        sa.Column("tools_count", sa.Integer(), nullable=True, primary_key=False),
        sa.Column("response_summary_json", sa.Text(), nullable=True, primary_key=False),
        sa.Column("started_at", sa.Text(), nullable=False, primary_key=False),
        sa.Column("finished_at", sa.Text(), nullable=True, primary_key=False),
        sa.Column("duration_ms", sa.Integer(), nullable=True, primary_key=False),
        sa.Column("error", sa.Text(), nullable=True, primary_key=False),
        sa.Column(
            "source", sa.Text(), nullable=True, primary_key=False, server_default="ui"
        ),
        sa.Column("prompt_tokens", sa.Integer(), nullable=True, primary_key=False),
        sa.Column("completion_tokens", sa.Integer(), nullable=True, primary_key=False),
        sa.Column("cached_tokens", sa.Integer(), nullable=True, primary_key=False),
        sa.Column("request_url", sa.Text(), nullable=True, primary_key=False),
        sa.Column("decision_trace_json", sa.Text(), nullable=True, primary_key=False),
        sa.Index("uq_payloads_session_loop", "session_id", "loop_name", unique=True),
        sa.Index("idx_payloads_session", "session_id", "seq", unique=False),
    )
    sa.Table(
        "payload_annotations",
        metadata,
        sa.Column("id", sa.Text(), nullable=False, primary_key=True),
        sa.Column(
            "payload_id",
            sa.Text(),
            sa.ForeignKey("llm_payloads.id", ondelete="CASCADE"),
            nullable=False,
            primary_key=False,
        ),
        sa.Column("session_id", sa.Text(), nullable=False, primary_key=False),
        sa.Column("message_index", sa.Integer(), nullable=True, primary_key=False),
        sa.Column("anchor_text", sa.Text(), nullable=False, primary_key=False),
        sa.Column("anchor_offset", sa.Integer(), nullable=True, primary_key=False),
        sa.Column("anchor_length", sa.Integer(), nullable=True, primary_key=False),
        sa.Column("comment", sa.Text(), nullable=False, primary_key=False),
        sa.Column("created_at", sa.Text(), nullable=False, primary_key=False),
        sa.Column("updated_at", sa.Text(), nullable=False, primary_key=False),
        sa.Index("idx_annotations_payload", "payload_id", unique=False),
        sa.Index("idx_annotations_session", "session_id", unique=False),
    )
    sa.Table(
        "daemon_instances",
        metadata,
        sa.Column("id", sa.Text(), nullable=False, primary_key=True),
        sa.Column("user_id", sa.Text(), nullable=False, primary_key=False),
        sa.Column("machine_id", sa.Text(), nullable=False, primary_key=False),
        sa.Column("label", sa.Text(), nullable=False, primary_key=False),
        sa.Column("hostname", sa.Text(), nullable=True, primary_key=False),
        sa.Column("os", sa.Text(), nullable=True, primary_key=False),
        sa.Column("arch", sa.Text(), nullable=True, primary_key=False),
        sa.Column("blade_home", sa.Text(), nullable=True, primary_key=False),
        sa.Column("workspace", sa.Text(), nullable=True, primary_key=False),
        sa.Column(
            "allowed_paths",
            sa.Text(),
            nullable=False,
            primary_key=False,
            server_default='["~/"]',
        ),
        sa.Column(
            "agent_runtimes",
            sa.Text(),
            nullable=False,
            primary_key=False,
            server_default="[]",
        ),
        sa.Column("daemon_version", sa.Text(), nullable=True, primary_key=False),
        sa.Column("created_at", sa.Text(), nullable=False, primary_key=False),
        sa.Column("last_seen_at", sa.Text(), nullable=True, primary_key=False),
        sa.UniqueConstraint("user_id", "machine_id", name="uq_daemon_user_machine"),
        sa.Index("idx_daemon_instances_user", "user_id", unique=False),
    )
    return metadata.tables


def upgrade() -> None:
    if op.get_bind().dialect.name != "sqlite":
        return
    # copy_from describes the frozen target, not the retired source columns.
    # Bootstrap has already supplied every target column; all values copy intact.
    for name, table in _tables().items():
        with op.batch_alter_table(name, copy_from=table, recreate="always"):
            pass


def downgrade() -> None:
    pass  # Old placeholder columns have no supported consumer.
