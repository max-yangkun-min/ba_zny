"""merge LLM payload and platform schema heads

Revision ID: f2a3b4c5d6e7
Revises: a1b2c3d4e5f6, e1f2a3b4c5d6
Create Date: 2026-07-31
"""

from collections.abc import Sequence


revision: str = "f2a3b4c5d6e7"
down_revision: tuple[str, str] = ("a1b2c3d4e5f6", "e1f2a3b4c5d6")
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    pass


def downgrade() -> None:
    pass
