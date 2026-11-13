"""Store queued input reception metadata directly on queued_chat_messages."""
from alembic import op
import sqlalchemy as sa

revision = "b5583d1b2c3d"
down_revision = "a4472c0a1b2c"
branch_labels = None
depends_on = None


def upgrade():
    existing: set[str] = set()
    if not op.get_context().as_sql:
        existing = {c["name"] for c in sa.inspect(op.get_bind()).get_columns("queued_chat_messages")}
    for name in ("input_kind", "received_at", "time_zone"):
        if name not in existing:
            op.add_column("queued_chat_messages", sa.Column(name, sa.Text, nullable=True))


def downgrade():
    op.drop_column("queued_chat_messages", "time_zone")
    op.drop_column("queued_chat_messages", "received_at")
    op.drop_column("queued_chat_messages", "input_kind")
