"""Drop the retired board run cleanup fields.

Revision ID: f274c19d0a82
Revises: d4673b1c2d3e
"""

import sqlalchemy as sa
from alembic import op

revision = "f274c19d0a82"
down_revision = "d4673b1c2d3e"
branch_labels = None
depends_on = None

TABLE = "agent_board_task_run"
INDEX = "idx_agent_board_task_run_cleanup_state"


def upgrade() -> None:
    inspector = sa.inspect(op.get_bind())
    if not inspector.has_table(TABLE):
        return

    if any(index["name"] == INDEX for index in inspector.get_indexes(TABLE)):
        op.drop_index(INDEX, table_name=TABLE)

    columns = {column["name"] for column in inspector.get_columns(TABLE)}
    # Native DROP COLUMN preserves the table referenced by board task events.
    for name in ("cleaned_at", "cleanup_state", "cleanup_lease_until", "cleanup_attempts"):
        if name in columns:
            op.drop_column(TABLE, name)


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
