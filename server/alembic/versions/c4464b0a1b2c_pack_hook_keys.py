"""Store per-user style message credentials as hashes with shared rate counters."""
from alembic import op
from blade_agent.host.db_models import PackHookKeyRow

revision = "c4464b0a1b2c"
down_revision = "f4463a1b2c3d"
branch_labels = None
depends_on = None


def upgrade():
    PackHookKeyRow.__table__.create(op.get_bind(), checkfirst=True)


def downgrade():
    op.drop_table("pack_hook_key")
