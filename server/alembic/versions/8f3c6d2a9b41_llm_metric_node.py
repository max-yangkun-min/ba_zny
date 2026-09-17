"""Record execution node for newly completed model calls.

Revision ID: 8f3c6d2a9b41
Revises: 7c2e9b4a1f30
"""

import sqlalchemy as sa
from alembic import op

revision = "8f3c6d2a9b41"
down_revision = "7c2e9b4a1f30"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Historical ownership cannot be reconstructed from the current lease.
    op.add_column("llm_call_metrics", sa.Column("node_id", sa.Text(), nullable=True))


def downgrade() -> None:
    op.drop_column("llm_call_metrics", "node_id")
