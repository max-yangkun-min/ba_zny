"""daemon multi-instance + session runtime binding

Revision ID: e2f3a4b5c6d7
Revises: d1a2b3c4e5f6
Create Date: 2026-07-15
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "e2f3a4b5c6d7"
down_revision: str | None = "d1a2b3c4e5f6"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "daemon_instances",
        sa.Column("id", sa.Text(), primary_key=True),
        sa.Column("user_id", sa.Text(), nullable=False),
        sa.Column("machine_id", sa.Text(), nullable=False),
        sa.Column("label", sa.Text(), nullable=False),
        sa.Column("hostname", sa.Text(), nullable=True),
        sa.Column("blade_home", sa.Text(), nullable=True),
        sa.Column("workspace", sa.Text(), nullable=True),
        sa.Column(
            "allowed_paths", sa.Text(), nullable=False, server_default='["~/"]'
        ),
        sa.Column("created_at", sa.Text(), nullable=False),
        sa.Column("last_seen_at", sa.Text(), nullable=True),
        sa.UniqueConstraint("user_id", "machine_id", name="uq_daemon_user_machine"),
    )
    op.create_index(
        "idx_daemon_instances_user", "daemon_instances", ["user_id"]
    )

    op.create_table(
        "session_runtime",
        sa.Column("session_id", sa.Text(), primary_key=True),
        sa.Column("runtime_type", sa.Text(), nullable=False),
        sa.Column("daemon_id", sa.Text(), nullable=True),
        sa.Column("blade_home", sa.Text(), nullable=True),
        sa.Column("bound_at", sa.Text(), nullable=False),
    )

    op.drop_column("users", "daemon_allowed_paths")
    op.drop_column("users", "daemon_enabled")
    op.drop_column("users", "daemon_key_hash")


def downgrade() -> None:
    op.add_column(
        "users", sa.Column("daemon_key_hash", sa.Text(), nullable=True)
    )
    op.add_column(
        "users",
        sa.Column(
            "daemon_enabled",
            sa.Boolean(),
            server_default=sa.false(),
            nullable=False,
        ),
    )
    op.add_column(
        "users",
        sa.Column(
            "daemon_allowed_paths",
            sa.Text(),
            server_default='["~/"]',
            nullable=False,
        ),
    )
    op.drop_table("session_runtime")
    op.drop_table("daemon_instances")
