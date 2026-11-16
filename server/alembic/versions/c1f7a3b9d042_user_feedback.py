"""Add user feedback threads, messages, images and webhook endpoints."""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "c1f7a3b9d042"
down_revision = "d9a10b45c721"
branch_labels = None
depends_on = None


def upgrade() -> None:
    if not op.get_context().as_sql:
        connection = op.get_bind()
        # Legacy SQLite bootstrap creates all four tables and their indexes
        # from current metadata before running the versioned migration chain.
        if connection.dialect.name == "sqlite" and {
            "feedback_thread", "feedback_message",
            "feedback_attachment", "feedback_webhook",
        } <= set(sa.inspect(connection).get_table_names()):
            return
    op.create_table(
        "feedback_thread",
        sa.Column("id", sa.Text(), nullable=False),
        sa.Column("user_id", sa.Text(), nullable=False),
        sa.Column("user_name", sa.Text(), server_default="", nullable=False),
        sa.Column("title", sa.Text(), nullable=False),
        sa.Column("status", sa.Text(), server_default="open", nullable=False),
        sa.Column("message_count", sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column("unread_for_user", sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column("unread_for_admin", sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column("created_at", sa.Text(), nullable=False),
        sa.Column("last_message_at", sa.Text(), nullable=False),
        sa.Column("updated_at", sa.Text(), nullable=False),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "idx_feedback_thread_user", "feedback_thread", ["user_id", "created_at"]
    )
    op.create_index(
        "idx_feedback_thread_admin", "feedback_thread", ["status", "last_message_at"]
    )
    op.create_table(
        "feedback_message",
        sa.Column("id", sa.Text(), nullable=False),
        sa.Column("thread_id", sa.Text(), nullable=False),
        sa.Column("author_id", sa.Text(), nullable=False),
        sa.Column("author_name", sa.Text(), server_default="", nullable=False),
        sa.Column("author_role", sa.Text(), nullable=False),
        sa.Column("body", sa.Text(), server_default="", nullable=False),
        sa.Column("created_at", sa.Text(), nullable=False),
        sa.ForeignKeyConstraint(["thread_id"], ["feedback_thread.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "idx_feedback_message_thread", "feedback_message", ["thread_id", "created_at"]
    )
    op.create_table(
        "feedback_attachment",
        sa.Column("id", sa.Text(), nullable=False),
        sa.Column("thread_id", sa.Text(), nullable=False),
        sa.Column("message_id", sa.Text(), nullable=False),
        sa.Column("filename", sa.Text(), nullable=False),
        sa.Column("mime", sa.Text(), nullable=False),
        sa.Column("size", sa.Integer(), nullable=False),
        sa.Column("storage_key", sa.Text(), nullable=False),
        sa.Column("created_at", sa.Text(), nullable=False),
        sa.ForeignKeyConstraint(["thread_id"], ["feedback_thread.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(
            ["message_id"], ["feedback_message.id"], ondelete="CASCADE"
        ),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "idx_feedback_attachment_message", "feedback_attachment", ["message_id"]
    )
    op.create_table(
        "feedback_webhook",
        sa.Column("id", sa.Text(), nullable=False),
        sa.Column("label", sa.Text(), server_default="", nullable=False),
        sa.Column("url", sa.Text(), nullable=False),
        sa.Column("enabled", sa.Boolean(), server_default=sa.true(), nullable=False),
        sa.Column("created_at", sa.Text(), nullable=False),
        sa.Column("updated_at", sa.Text(), nullable=False),
        sa.Column("last_sent_at", sa.Text(), nullable=True),
        sa.Column("last_error", sa.Text(), nullable=True),
        sa.PrimaryKeyConstraint("id"),
    )


def downgrade() -> None:
    op.drop_table("feedback_webhook")
    op.drop_index("idx_feedback_attachment_message", table_name="feedback_attachment")
    op.drop_table("feedback_attachment")
    op.drop_index("idx_feedback_message_thread", table_name="feedback_message")
    op.drop_table("feedback_message")
    op.drop_index("idx_feedback_thread_admin", table_name="feedback_thread")
    op.drop_index("idx_feedback_thread_user", table_name="feedback_thread")
    op.drop_table("feedback_thread")
