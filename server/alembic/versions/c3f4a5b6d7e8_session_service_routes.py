"""session service routes

Revision ID: c3f4a5b6d7e8
Revises: c8a1f92d4e70
Create Date: 2026-07-13
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "c3f4a5b6d7e8"
down_revision: str | None = "c8a1f92d4e70"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "session_service_routes",
        sa.Column("session_id", sa.Text(), nullable=False),
        sa.Column("service_url", sa.Text(), nullable=False),
        sa.Column("created_at", sa.Text(), nullable=False),
        sa.Column("updated_at", sa.Text(), nullable=False),
        sa.PrimaryKeyConstraint("session_id"),
    )
    op.create_index(
        "idx_session_service_routes_service",
        "session_service_routes",
        ["service_url"],
        unique=False,
    )


def downgrade() -> None:
    op.drop_index("idx_session_service_routes_service", table_name="session_service_routes")
    op.drop_table("session_service_routes")
