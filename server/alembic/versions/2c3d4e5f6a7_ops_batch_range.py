"""store the session coverage range for operations batches"""
from alembic import op
import sqlalchemy as sa

revision = "2c3d4e5f6a7"
down_revision = "1b2c3d4e5f6"
branch_labels = None
depends_on = None

def upgrade() -> None:
    op.add_column("ops_batch", sa.Column("analysis_start", sa.Text(), nullable=True))
    op.add_column("ops_batch", sa.Column("analysis_end", sa.Text(), nullable=True))

def downgrade() -> None:
    op.drop_column("ops_batch", "analysis_end")
    op.drop_column("ops_batch", "analysis_start")
