"""Keep the retired board run cleanup fields and index."""

import sqlalchemy as sa
from alembic import op

revision = "f274c19d0a82"
down_revision = "d4673b1c2d3e"
branch_labels = None
depends_on = None


TABLE = "agent_board_task_run"
INDEX = "idx_agent_board_task_run_cleanup_state"


def upgrade() -> None:
    # Keep historical data available for the expand-only upgrade.
    pass


def downgrade() -> None:
    inspector = sa.inspect(op.get_bind())
    columns = {column["name"] for column in inspector.get_columns(TABLE)}
    # Restore the old schema. Historical cleanup values require a backup.
    for column in (
        sa.Column("cleaned_at", sa.Text(), nullable=True),
        sa.Column("cleanup_state", sa.Text(), nullable=False, server_default="pending"),
        sa.Column("cleanup_lease_until", sa.Text(), nullable=True),
        sa.Column("cleanup_attempts", sa.Integer(), nullable=False, server_default="0"),
    ):
        if column.name not in columns:
            op.add_column(TABLE, column)

    if not any(index["name"] == INDEX for index in inspector.get_indexes(TABLE)):
        op.create_index(INDEX, TABLE, ["cleanup_state"])
