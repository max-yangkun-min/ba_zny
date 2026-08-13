"""Add the user's response speed and quality preference.

Revision ID: 9c0d1e2f3a4b
Revises: 8b9c0d1e2f3a
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision: str = "9c0d1e2f3a4b"
down_revision: str | None = "8b9c0d1e2f3a"
branch_labels: str | None = None
depends_on: str | None = None


def upgrade() -> None:
    op.add_column(
        "user_profiles",
        sa.Column(
            "response_effort",
            sa.Integer(),
            nullable=False,
            server_default=sa.text("5"),
        ),
    )


def downgrade() -> None:
    op.drop_column("user_profiles", "response_effort")
