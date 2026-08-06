"""remember what was running on an App Dev port

Revision ID: b3c4d5e6f7a8
Revises: a2b3c4d5e6f7
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "b3c4d5e6f7a8"
down_revision: str | None = "a2b3c4d5e6f7"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "app_dev_port_lease",
        sa.Column("last_command", sa.Text(), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("app_dev_port_lease", "last_command")
