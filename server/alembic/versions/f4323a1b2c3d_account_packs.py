"""Account packs and immutable releases."""
from alembic import op
from blade_agent.host.db_models import PackVersionRow, PackInstallRow

revision = "f4323a1b2c3d"
down_revision = "4a7d0e3f6b91"
branch_labels = None
depends_on = None


def upgrade() -> None:
    for table in (PackVersionRow.__table__, PackInstallRow.__table__):
        table.create(op.get_bind(), checkfirst=True)


def downgrade() -> None:
    # Preserve users' customizations on application rollback.
    pass
