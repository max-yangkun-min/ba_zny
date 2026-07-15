"""daemon instances: add os and arch columns

Revision ID: a1b2c3d4e5f7
Revises: f3a4b5c6d7e8
Create Date: 2026-07-15
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "a1b2c3d4e5f7"
down_revision: str | None = "f3a4b5c6d7e8"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("daemon_instances", sa.Column("os", sa.Text(), nullable=True))
    op.add_column("daemon_instances", sa.Column("arch", sa.Text(), nullable=True))


def downgrade() -> None:
    op.drop_column("daemon_instances", "arch")
    op.drop_column("daemon_instances", "os")
