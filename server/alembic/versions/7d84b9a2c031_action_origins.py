"""Flat root triggers and input bindings; never infer owner authority from model text."""
import sqlalchemy as sa
from alembic import op

revision = "7d84b9a2c031"
down_revision = "4a7d0e3f6b91"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # SQLite legacy bootstrap can already have created the current metadata.
    inspector = sa.inspect(op.get_bind())
    if not inspector.has_table("action_origins"):
        op.create_table("action_origins",
                        sa.Column("owner_id", sa.Text(), nullable=False),
                        sa.Column("id", sa.Text(), nullable=False),
                        sa.Column("payload", sa.Text(), nullable=False),
                        sa.Column("private_read", sa.Integer(), nullable=False, server_default="0"),
                        sa.PrimaryKeyConstraint("owner_id", "id"))
    if not inspector.has_table("input_origin_bindings"):
        op.create_table("input_origin_bindings",
                        sa.Column("owner_id", sa.Text(), nullable=False),
                        sa.Column("session_id", sa.Text(), nullable=False),
                        sa.Column("request_id", sa.Text(), nullable=False),
                        sa.Column("origin_ids", sa.Text(), nullable=False),
                        sa.PrimaryKeyConstraint("owner_id", "session_id", "request_id"))


def downgrade() -> None:
    for table in ("input_origin_bindings", "action_origins"):
        op.drop_table(table)
