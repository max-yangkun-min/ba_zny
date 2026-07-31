"""record why one LLM request looks the way it does

Revision ID: a1b2c3d4e5f6
Revises: f8b9c0d1e2f3
Create Date: 2026-07-27
"""

from typing import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "a1b2c3d4e5f6"
down_revision: str | None = "a9c0d1e2f3a4"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "llm_payloads",
        sa.Column("decision_trace_json", sa.Text(), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("llm_payloads", "decision_trace_json")
