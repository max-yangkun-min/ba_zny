"""Retire unused BA schedules; PA owns new scheduled work."""
import sqlalchemy as sa
from alembic import op

revision = "3626d4e5f6a7"
down_revision = "3535a1b2c3d4"
branch_labels = None
depends_on = None


def upgrade() -> None:
    tables = set(sa.inspect(op.get_bind()).get_table_names())
    for name in ("scheduled_task_sessions", "scheduled_task_runs", "scheduled_tasks"):
        if name in tables:
            op.drop_table(name)


def downgrade() -> None:
    raise NotImplementedError("Retired BA schedules are not restored")
