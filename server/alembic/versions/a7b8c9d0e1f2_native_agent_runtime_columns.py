"""Store the native agent runtime inventory and each session's provider thread."""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op


revision: str = "a7b8c9d0e1f2"
down_revision: str | None = "8d1e2f3a4b5c"
branch_labels: str | None = None
depends_on: str | None = None


def upgrade() -> None:
    op.add_column(
        "daemon_instances",
        sa.Column(
            "agent_runtimes",
            sa.Text(),
            nullable=False,
            server_default="[]",
        ),
    )
    op.add_column(
        "daemon_instances",
        sa.Column("daemon_version", sa.Text(), nullable=True),
    )
    op.add_column(
        "session_runtime",
        sa.Column("agent_runtime_id", sa.Text(), nullable=True),
    )
    op.add_column(
        "session_runtime",
        sa.Column("provider_thread_id", sa.Text(), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("session_runtime", "provider_thread_id")
    op.drop_column("session_runtime", "agent_runtime_id")
    op.drop_column("daemon_instances", "daemon_version")
    op.drop_column("daemon_instances", "agent_runtimes")
