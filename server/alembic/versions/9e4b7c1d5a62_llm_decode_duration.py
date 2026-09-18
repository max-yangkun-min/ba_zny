"""Store observed decode duration for newly completed model calls."""

import sqlalchemy as sa
from alembic import op

revision = "9e4b7c1d5a62"
down_revision = "9b4d6e8f1a23"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("llm_call_metrics", sa.Column("stream_duration_ms", sa.Integer(), nullable=True))


def downgrade() -> None:
    op.drop_column("llm_call_metrics", "stream_duration_ms")
