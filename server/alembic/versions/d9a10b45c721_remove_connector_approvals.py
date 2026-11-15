"""Remove connector confirmations; retain immutable input origins."""
from alembic import op
import sqlalchemy as sa

revision = "d9a10b45c721"
down_revision = "b471e0a31d29"
branch_labels = None
depends_on = None


def upgrade() -> None:
    inspector = sa.inspect(op.get_bind())
    for table in ("action_approval_events", "connector_approvals"):
        if inspector.has_table(table):
            op.drop_table(table)
    if "private_read" in {c["name"] for c in inspector.get_columns("action_origins")}:
        op.drop_column("action_origins", "private_read")


def downgrade() -> None:
    raise NotImplementedError("Removed confirmations cannot be restored")
