"""Fence daemon runtime work across session deletion."""

import sqlalchemy as sa
from alembic import op

revision = "d9e0f1a2b3c4"
down_revision = "c8d9e0f1a2b3"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("session_runtime", sa.Column("runtime_generation", sa.Integer(), nullable=False, server_default=sa.text("1")))
    op.add_column("session_runtime", sa.Column("runtime_state", sa.Text(), nullable=False, server_default="active"))


def downgrade() -> None:
    op.drop_column("session_runtime", "runtime_state")
    op.drop_column("session_runtime", "runtime_generation")
