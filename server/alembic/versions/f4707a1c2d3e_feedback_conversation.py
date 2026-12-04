"""Add optional category and conversation consent to feedback threads."""

import sqlalchemy as sa
from alembic import op

revision = "f4707a1c2d3e"
down_revision = "f4885a1b2c3d"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Older SQLite workspaces create missing tables from current metadata first.
    existing = set()
    if not op.get_context().as_sql:
        existing = {
            column["name"]
            for column in sa.inspect(op.get_bind()).get_columns("feedback_thread")
        }
    for name in ("kind", "session_id", "session_cutoff_at"):
        if name not in existing:
            op.add_column("feedback_thread", sa.Column(name, sa.Text(), nullable=True))


def downgrade() -> None:
    for name in ("session_cutoff_at", "session_id", "kind"):
        op.drop_column("feedback_thread", name)
