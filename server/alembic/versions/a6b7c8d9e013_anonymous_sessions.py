"""Register anonymous session capabilities without changing ordinary sessions."""

import sqlalchemy as sa
from alembic import op

revision = "a6b7c8d9e013"
down_revision = "a13d46b802f1"
branch_labels = None
depends_on = None


def upgrade():
    if "anonymous_sessions" not in sa.inspect(op.get_bind()).get_table_names():
        op.create_table(
            "anonymous_sessions",
            sa.Column("session_id", sa.Text(), sa.ForeignKey("sessions.id", ondelete="CASCADE"), primary_key=True),
            sa.Column("created_by", sa.Text(), nullable=False),
        )

    if "ix_anonymous_sessions_created_by" not in {
        index["name"] for index in sa.inspect(op.get_bind()).get_indexes("anonymous_sessions")
    }:
        op.create_index("ix_anonymous_sessions_created_by", "anonymous_sessions", ["created_by"])


def downgrade():
    op.drop_table("anonymous_sessions")
