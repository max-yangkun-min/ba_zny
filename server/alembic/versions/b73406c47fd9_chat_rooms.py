"""Group chat rooms: rooms, members, message stream."""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "b73406c47fd9"
down_revision = "c5e1a70d3f82"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "chat_room",
        sa.Column("id", sa.Text(), primary_key=True),
        sa.Column("name", sa.Text(), nullable=False),
        sa.Column("created_by", sa.Text(), nullable=False),
        sa.Column("created_at", sa.Text(), nullable=False),
        sa.Column("updated_at", sa.Text(), nullable=False),
        sa.Column("archived_at", sa.Text(), nullable=True),
    )
    op.create_index(
        "idx_chat_room_created_by", "chat_room", ["created_by", "created_at"]
    )

    op.create_table(
        "chat_room_member",
        sa.Column("id", sa.Text(), primary_key=True),
        sa.Column("room_id", sa.Text(), nullable=False),
        sa.Column("kind", sa.Text(), nullable=False),
        sa.Column("user_id", sa.Text(), nullable=False),
        sa.Column("agent_ref", sa.Text(), nullable=False, server_default=""),
        sa.Column("session_id", sa.Text(), nullable=True),
        sa.Column("display_name", sa.Text(), nullable=False),
        sa.Column("avatar_url", sa.Text(), nullable=False, server_default=""),
        sa.Column("delivery_mode", sa.Text(), nullable=False, server_default="duty"),
        sa.Column("wake_prompt", sa.Text(), nullable=False, server_default=""),
        sa.Column("added_by", sa.Text(), nullable=False),
        sa.Column("joined_at", sa.Text(), nullable=False),
        sa.Column("removed_at", sa.Text(), nullable=True),
        sa.ForeignKeyConstraint(["room_id"], ["chat_room.id"], ondelete="CASCADE"),
    )
    op.create_index("idx_chat_room_member_room", "chat_room_member", ["room_id"])
    op.create_index("idx_chat_room_member_user", "chat_room_member", ["user_id"])

    op.create_table(
        "chat_room_message",
        sa.Column("id", sa.Text(), primary_key=True),
        sa.Column("room_id", sa.Text(), nullable=False),
        sa.Column("seq", sa.Integer(), nullable=False),
        sa.Column("author_member_id", sa.Text(), nullable=False),
        sa.Column("text", sa.Text(), nullable=False, server_default=""),
        sa.Column("mentions_json", sa.Text(), nullable=False, server_default="[]"),
        sa.Column("in_reply_to_seq", sa.Integer(), nullable=True),
        sa.Column("created_at", sa.Text(), nullable=False),
        sa.ForeignKeyConstraint(["room_id"], ["chat_room.id"], ondelete="CASCADE"),
        sa.UniqueConstraint("room_id", "seq", name="uq_chat_room_message_seq"),
    )
    op.create_index(
        "idx_chat_room_message_room_seq", "chat_room_message", ["room_id", "seq"]
    )


def downgrade() -> None:
    op.drop_index("idx_chat_room_message_room_seq", table_name="chat_room_message")
    op.drop_table("chat_room_message")
    op.drop_index("idx_chat_room_member_user", table_name="chat_room_member")
    op.drop_index("idx_chat_room_member_room", table_name="chat_room_member")
    op.drop_table("chat_room_member")
    op.drop_index("idx_chat_room_created_by", table_name="chat_room")
    op.drop_table("chat_room")
