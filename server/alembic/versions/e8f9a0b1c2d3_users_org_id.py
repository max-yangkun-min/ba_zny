"""add users org_id

Revision ID: e8f9a0b1c2d3
Revises: d5e6f7a8b9c0
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op


revision: str = "e8f9a0b1c2d3"
down_revision: str | None = "d5e6f7a8b9c0"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _columns(table_name: str) -> set[str]:
    bind = op.get_bind()
    return {column["name"] for column in sa.inspect(bind).get_columns(table_name)}


def upgrade() -> None:
    if "org_id" not in _columns("users"):
        op.add_column("users", sa.Column("org_id", sa.Text(), nullable=True))


def downgrade() -> None:
    if "org_id" in _columns("users"):
        op.drop_column("users", "org_id")
