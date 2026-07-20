"""sdk authorization tokens

Revision ID: b2c3d4e5f6a7
Revises: 1d7e9f3a5b6c
Create Date: 2026-07-20
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "b2c3d4e5f6a7"
down_revision: str | None = "1d7e9f3a5b6c"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "sdk_authorization_tokens",
        sa.Column("token_hash", sa.Text(), primary_key=True),
        sa.Column("kind", sa.Text(), nullable=False),
        sa.Column("user_id", sa.Text(), nullable=False),
        sa.Column("client_origin", sa.Text(), nullable=False),
        sa.Column("state_hash", sa.Text(), nullable=False),
        sa.Column("expires_at", sa.Text(), nullable=False),
        sa.Column("consumed_at", sa.Text(), nullable=True),
        sa.Column("created_at", sa.Text(), nullable=False),
    )
    op.create_index(
        "idx_sdk_authorization_tokens_expiry",
        "sdk_authorization_tokens",
        ["expires_at", "consumed_at"],
    )


def downgrade() -> None:
    op.drop_index(
        "idx_sdk_authorization_tokens_expiry",
        table_name="sdk_authorization_tokens",
    )
    op.drop_table("sdk_authorization_tokens")
