"""Add account-scoped user profiles.

Revision ID: 7a8b9c0d1e2f
Revises: 64fa293719a2
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision: str = "7a8b9c0d1e2f"
down_revision: str | None = "64fa293719a2"
branch_labels: str | None = None
depends_on: str | None = None


def upgrade() -> None:
    op.create_table(
        "user_profiles",
        sa.Column("user_id", sa.Text(), nullable=False),
        sa.Column("work_identity", sa.Text(), nullable=True),
        sa.Column("primary_goal", sa.Text(), nullable=True),
        sa.Column("coding_experience", sa.Text(), nullable=True),
        sa.Column("result_preference", sa.Text(), nullable=True),
        sa.Column(
            "onboarding_handled",
            sa.Boolean(),
            nullable=False,
            server_default=sa.false(),
        ),
        sa.Column(
            "updated_at",
            sa.TIMESTAMP(timezone=True),
            nullable=False,
            server_default=sa.func.now(),
        ),
        sa.PrimaryKeyConstraint("user_id"),
    )


def downgrade() -> None:
    op.drop_table("user_profiles")
