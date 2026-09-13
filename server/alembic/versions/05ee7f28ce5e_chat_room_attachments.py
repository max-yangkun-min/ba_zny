"""Structured file references on room messages."""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "05ee7f28ce5e"
down_revision = "dd4f3a00700f"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "chat_room_message",
        sa.Column(
            "attachments_json", sa.Text(), nullable=False, server_default="[]"
        ),
    )


def downgrade() -> None:
    op.drop_column("chat_room_message", "attachments_json")
