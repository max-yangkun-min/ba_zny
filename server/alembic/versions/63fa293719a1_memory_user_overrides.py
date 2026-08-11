"""Per-user disable override for shared memories (biz_role/skill_comment).

Revision ID: 63fa293719a1
Revises: c5d6e7f8a9b0
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision: str = "63fa293719a1"
down_revision: str | None = "c5d6e7f8a9b0"
branch_labels: str | None = None
depends_on: str | None = None


def upgrade() -> None:
    op.create_table(
        "memory_user_overrides",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("memory_id", sa.Integer(), nullable=False),
        sa.Column("user_id", sa.Text(), nullable=False),
        sa.Column(
            "disabled", sa.Boolean(), server_default=sa.false(), nullable=False
        ),
        sa.Column("created_at", sa.Text(), nullable=False),
        sa.Column("updated_at", sa.Text(), nullable=False),
        sa.PrimaryKeyConstraint("id"),
        sa.ForeignKeyConstraint(
            ["memory_id"], ["memories.id"], ondelete="CASCADE"
        ),
        sa.UniqueConstraint(
            "memory_id", "user_id", name="idx_memory_user_overrides_uniq"
        ),
    )


def downgrade() -> None:
    op.drop_table("memory_user_overrides")
