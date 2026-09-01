"""Record runtime versions on sessions."""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0a1b2c3d4e5f"
down_revision = "f9a0b1c2d3e4"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("sessions", sa.Column("ba_version", sa.Text(), nullable=True))
    op.add_column(
        "sessions", sa.Column("sandbox_version", sa.Text(), nullable=True)
    )


def downgrade() -> None:
    op.drop_column("sessions", "sandbox_version")
    op.drop_column("sessions", "ba_version")
