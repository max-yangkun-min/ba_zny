"""Frozen owner approvals and durable delivery facts."""
import sqlalchemy as sa
from alembic import op

revision = "b82c16f0d933"
down_revision = "7d84b9a2c031"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Legacy SQLite bootstrap creates current metadata before running revisions.
    inspector = sa.inspect(op.get_bind())
    if "item_id" not in {column["name"] for column in inspector.get_columns("input_origin_bindings")}:
        op.add_column("input_origin_bindings", sa.Column("item_id", sa.Text(), nullable=False, server_default=""))
    if not inspector.has_table("action_owner_locks"):
        op.create_table("action_owner_locks", sa.Column("owner_id", sa.Text(), primary_key=True))
    if not inspector.has_table("connector_approvals"):
        op.create_table(
            "connector_approvals",
            sa.Column("id", sa.Text(), primary_key=True),
            *[sa.Column(name, sa.Text(), nullable=False) for name in
              ("owner_id", "call_key", "session_id", "request_id", "execution_id", "adapter", "payload", "digest", "state")],
            sa.Column("revision", sa.Integer(), nullable=False),
            *[sa.Column(name, sa.BigInteger(), nullable=False) for name in
              ("created_at", "expires_at", "updated_at")],
            *[sa.Column(name, sa.Text(), nullable=False, server_default="") for name in
              ("decision_request_id", "actor_id", "dispatch_id", "result", "error")],
            sa.Column("remote_started", sa.Integer(), nullable=False, server_default="0"),
            sa.UniqueConstraint("owner_id", "call_key"),
        )
        op.create_index("connector_approvals_pending", "connector_approvals", ["owner_id", "state", "created_at"])
        op.create_index("connector_approvals_session", "connector_approvals", ["owner_id", "session_id", "created_at"])
        op.create_index("connector_approvals_dispatch", "connector_approvals", ["state", "adapter", "updated_at"])
    if not inspector.has_table("action_approval_events"):
        op.create_table(
            "action_approval_events",
            sa.Column("id", sa.Text(), primary_key=True),
            *[sa.Column(name, sa.Text(), nullable=False) for name in ("owner_id", "approval_id", "kind")],
            sa.Column("revision", sa.Integer(), nullable=False),
            sa.Column("delivered", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("created_at", sa.BigInteger(), nullable=False),
            sa.UniqueConstraint("approval_id", "revision"),
        )


def downgrade() -> None:
    for table in ("action_approval_events", "connector_approvals", "action_owner_locks"):
        op.drop_table(table)
    op.drop_column("input_origin_bindings", "item_id")
