"""Retire session and project execution-environment selection."""
from alembic import op
import sqlalchemy as sa

revision = "3641a1b2c3d4"
down_revision = "3626d4e5f6a7"
branch_labels = None
depends_on = None


def upgrade() -> None:
    tables = set(sa.inspect(op.get_bind()).get_table_names())
    for table in ("agent_board_project_runtime", "session_runtime"):
        if table in tables:
            op.drop_table(table)


def downgrade() -> None:
    raise RuntimeError("Execution-environment selection has been retired")
