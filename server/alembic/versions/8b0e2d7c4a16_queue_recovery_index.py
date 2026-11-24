"""Index queued messages by recovery status and session."""

from alembic import op

revision = "8b0e2d7c4a16"
down_revision = "f274c19d0a82"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        "CREATE INDEX IF NOT EXISTS idx_queued_chat_messages_status_session "
        "ON queued_chat_messages (status, session_id)"
    )


def downgrade() -> None:
    op.execute("DROP INDEX IF EXISTS idx_queued_chat_messages_status_session")
