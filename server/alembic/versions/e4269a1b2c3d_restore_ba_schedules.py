"""Restore BA schedules without rewriting retained tasks."""

from alembic import op
from blade_agent.host.db_models import ScheduledSessionRow
from blade_agent.server.db_models import ScheduledTaskRow, ScheduledTaskRunRow

revision = "e4269a1b2c3d"
down_revision = "c4a6d2f81b37"
branch_labels = None
depends_on = None


def upgrade() -> None:
    for table in (ScheduledTaskRow.__table__, ScheduledTaskRunRow.__table__, ScheduledSessionRow.__table__):
        table.create(op.get_bind(), checkfirst=True)


def downgrade() -> None:
    # Keep user schedules when rolling back application code.
    pass
