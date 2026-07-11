"""user sandbox port blocks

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
    op.add_column("sandbox_port_pool", sa.Column("user_id", sa.Text(), nullable=True))
    op.add_column(
        "sandbox_port_pool", sa.Column("lease_session_id", sa.Text(), nullable=True)
    )
    # Old reservations belonged to containers that startup cleanup removes.
    op.execute(
        "UPDATE sandbox_port_pool SET session_id = NULL, container_port = NULL, "
        "allocated_at = NULL, user_id = NULL, lease_session_id = NULL"
    )
    op.create_index(
        "idx_sandbox_port_user", "sandbox_port_pool", ["host_id", "user_id"], unique=False
    )
    op.create_index(
        "idx_sandbox_port_lease",
        "sandbox_port_pool",
        ["host_id", "lease_session_id"],
        unique=False,
    )


def downgrade() -> None:
    op.drop_index("idx_sandbox_port_lease", table_name="sandbox_port_pool")
    op.drop_index("idx_sandbox_port_user", table_name="sandbox_port_pool")
    op.drop_column("sandbox_port_pool", "lease_session_id")
    op.drop_column("sandbox_port_pool", "user_id")
