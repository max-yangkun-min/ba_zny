"""Agent icon name on room members (avatar_url stays URL-only)."""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0d42f51ed5f3"
down_revision = "05ee7f28ce5e"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "chat_room_member",
        sa.Column("icon", sa.Text(), nullable=False, server_default=""),
    )


def downgrade() -> None:
    op.drop_column("chat_room_member", "icon")
