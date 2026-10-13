"""Persist immutable SDK prepared request receipts."""
from alembic import op
import sqlalchemy as sa

revision = "a13d46b802f1"
down_revision = "f6a9c2e5b801"
branch_labels = None
depends_on = None


def upgrade():
    if sa.inspect(op.get_bind()).has_table("prepared_chat_requests"):
        return
    op.create_table(
        "prepared_chat_requests",
        sa.Column("session_id", sa.Text(), primary_key=True),
        sa.Column("client_request_id", sa.Text(), primary_key=True),
        sa.Column("item_id", sa.Text(), nullable=False),
        sa.Column("payload", sa.Text(), nullable=False),
    )


def downgrade():
    op.drop_table("prepared_chat_requests")
