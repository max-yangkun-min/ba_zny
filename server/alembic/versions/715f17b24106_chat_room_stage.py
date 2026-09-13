"""Shared stage on a chat room."""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "715f17b24106"
down_revision = "0d42f51ed5f3"
branch_labels = None
depends_on = None


def upgrade() -> None:
    for column in ("stage_file", "stage_holder_member_id", "stage_since"):
        op.add_column(
            "chat_room",
            sa.Column(column, sa.Text(), nullable=False, server_default=""),
        )


def downgrade() -> None:
    for column in ("stage_since", "stage_holder_member_id", "stage_file"):
        op.drop_column("chat_room", column)
