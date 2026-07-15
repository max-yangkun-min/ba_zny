"""add daemon columns to users

Revision ID: d1a2b3c4e5f6
Revises: c8a1f92d4e70
Create Date: 2026-07-15
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "d1a2b3c4e5f6"
down_revision: str | None = "c8a1f92d4e70"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("users", sa.Column("daemon_key_hash", sa.Text(), nullable=True))
    op.add_column(
        "users",
        sa.Column(
            "daemon_enabled", sa.Boolean(), server_default=sa.false(), nullable=False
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


def downgrade() -> None:
    op.drop_column("users", "daemon_allowed_paths")
    op.drop_column("users", "daemon_enabled")
    op.drop_column("users", "daemon_key_hash")
