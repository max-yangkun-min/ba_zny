"""track when an App Dev port lease was last seen listening

Revision ID: a2b3c4d5e6f7
Revises: e8f9a0b1c2d3
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "a2b3c4d5e6f7"
down_revision: str | None = "e8f9a0b1c2d3"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "app_dev_port_lease",
        sa.Column("last_active_at", sa.Text(), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("app_dev_port_lease", "last_active_at")
