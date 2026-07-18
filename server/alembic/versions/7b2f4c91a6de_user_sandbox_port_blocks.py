"""user sandbox port block schema checkpoint

Revision ID: 7b2f4c91a6de
Revises: 4d50690fd327
Create Date: 2026-07-11
"""

from collections.abc import Sequence

revision: str = "7b2f4c91a6de"
down_revision: str | None = "4d50690fd327"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    pass


def downgrade() -> None:
    pass
