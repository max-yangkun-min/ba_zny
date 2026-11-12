"""Store session compaction intent without product-owned numeric policy."""
from alembic import op
import sqlalchemy as sa

revision = "a4472c0a1b2c"
down_revision = "9e4469a1b2c3"
branch_labels = None
depends_on = None

def upgrade():
    op.add_column("sessions", sa.Column("compaction_preference", sa.Text, nullable=False, server_default="default"))

def downgrade():
    op.drop_column("sessions", "compaction_preference")
