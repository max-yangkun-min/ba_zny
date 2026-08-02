"""store atomic Solution identities on sessions

Revision ID: d5e6f7a8b9c0
Revises: c3d4e5f6a7b8
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "d5e6f7a8b9c0"
down_revision = "c3d4e5f6a7b8"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "sessions",
        sa.Column("solution_identity_json", sa.Text(), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("sessions", "solution_identity_json")
