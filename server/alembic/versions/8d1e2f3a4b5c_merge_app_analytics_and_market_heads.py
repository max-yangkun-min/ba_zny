"""merge app analytics and market version heads

Revision ID: 8d1e2f3a4b5c
Revises: 04bae5de3eb8, 74ab12cd34ef
Create Date: 2026-08-21
"""

from __future__ import annotations

from collections.abc import Sequence


revision: str = "8d1e2f3a4b5c"
down_revision: tuple[str, str] = ("04bae5de3eb8", "74ab12cd34ef")
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    pass


def downgrade() -> None:
    pass
