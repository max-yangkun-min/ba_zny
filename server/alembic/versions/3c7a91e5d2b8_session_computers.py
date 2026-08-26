"""session_computers: 会话可以操作哪些远程电脑。"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op


revision: str = "3c7a91e5d2b8"
down_revision: str | None = "a7b8c9d0e1f2"
branch_labels: str | None = None
depends_on: str | None = None


def _table_exists(name: str) -> bool:
    return sa.inspect(op.get_bind()).has_table(name)


def upgrade() -> None:
    if _table_exists("session_computers"):
        return
    op.create_table(
        "session_computers",
        sa.Column("session_id", sa.Text(), nullable=False),
        sa.Column("daemon_id", sa.Text(), nullable=False),
        sa.Column("user_id", sa.Text(), nullable=False),
        sa.Column(
            "enabled", sa.Boolean(), nullable=False, server_default=sa.true()
        ),
        sa.Column("created_at", sa.Text(), nullable=False),
        sa.Column("updated_at", sa.Text(), nullable=False),
        sa.PrimaryKeyConstraint("session_id", "daemon_id", name="pk_session_computers"),
    )
    op.create_index(
        "idx_session_computers_session", "session_computers", ["session_id"]
    )
    op.create_index("idx_session_computers_user", "session_computers", ["user_id"])
    op.create_index("idx_session_computers_daemon", "session_computers", ["daemon_id"])


def downgrade() -> None:
    op.drop_index("idx_session_computers_daemon", table_name="session_computers")
    op.drop_index("idx_session_computers_user", table_name="session_computers")
    op.drop_index("idx_session_computers_session", table_name="session_computers")
    op.drop_table("session_computers")
