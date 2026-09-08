"""Persist per-session plugin selection independently of public extra info."""
import sqlalchemy as sa
from alembic import op

revision = "c8d9e0f1a2b3"
down_revision = "b7c8d9e0f1a2"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("sessions", sa.Column("plugin_selection", sa.Text(), nullable=True))


def downgrade() -> None:
    op.drop_column("sessions", "plugin_selection")
