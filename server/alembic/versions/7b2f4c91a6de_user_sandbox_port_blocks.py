"""user sandbox port block schema checkpoint

Revision ID: 7b2f4c91a6de
Revises: 4d50690fd327
Create Date: 2026-07-11
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "7b2f4c91a6de"
down_revision: str | None = "4d50690fd327"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    columns = {column["name"] for column in inspector.get_columns("sandbox_port_pool")}
    indexes = {index["name"] for index in inspector.get_indexes("sandbox_port_pool")}

    if "user_id" not in columns:
        op.add_column("sandbox_port_pool", sa.Column("user_id", sa.Text(), nullable=True))
    if "idx_sandbox_port_user" not in indexes:
        op.create_index(
            "idx_sandbox_port_user",
            "sandbox_port_pool",
            ["host_id", "user_id"],
            unique=False,
        )

    for index_name in ("idx_sandbox_port_lease", "idx_sandbox_port_session"):
        if index_name in indexes:
            op.drop_index(index_name, table_name="sandbox_port_pool")
    for column_name in ("lease_session_id", "session_id", "container_port"):
        if column_name in columns:
            op.drop_column("sandbox_port_pool", column_name)
    if "sandbox_port_change_notifications" in inspector.get_table_names():
        op.drop_table("sandbox_port_change_notifications")


def downgrade() -> None:
    pass
