"""Merge flat approval and native mail schema heads."""
from alembic import op
import sqlalchemy as sa

revision = "b45f1a920c17"
down_revision = ("c91e72f6a304", "a4472c0a1b2c")
branch_labels = None
depends_on = None

def upgrade() -> None:
    # Resolve a co-consumed execution without scanning the session's history.
    existing = {index["name"] for index in sa.inspect(op.get_bind()).get_indexes("queued_chat_messages")}
    for name, column in (("queued_chat_messages_execution", "execution_id"), ("queued_chat_messages_target_run", "target_run_id")):
        if name not in existing:
            op.create_index(name, "queued_chat_messages", ["session_id", column])

def downgrade() -> None:
    op.drop_index("queued_chat_messages_target_run", table_name="queued_chat_messages")
    op.drop_index("queued_chat_messages_execution", table_name="queued_chat_messages")
