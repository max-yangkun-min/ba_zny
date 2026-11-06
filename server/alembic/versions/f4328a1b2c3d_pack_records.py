"""Data shared by pack pages and agent tools."""

from alembic import op
from blade_agent.host.db_models import PackRecordRow

revision = "f4328a1b2c3d"
down_revision = "f4327a1b2c3d"
branch_labels = None
depends_on = None


def upgrade() -> None:
    PackRecordRow.__table__.create(op.get_bind(), checkfirst=True)


def downgrade() -> None:
    # Disabling/rolling back a pack does not erase business records.
    pass
