"""Durable pack events, routes, deliveries and hard wakeup limits."""
from alembic import op
from blade_agent.host.db_models import (
    PackEventRow, PackRouteRow, PackDeliveryRow, PackDailyLimitRow, PackTagLimitRow,
)

revision = "f4327a1b2c3d"
down_revision = "f4323a1b2c3d"
branch_labels = None
depends_on = None


def upgrade() -> None:
    for model in (PackEventRow, PackRouteRow, PackDeliveryRow, PackDailyLimitRow, PackTagLimitRow):
        model.__table__.create(op.get_bind(), checkfirst=True)


def downgrade() -> None:
    # Retain pending deliveries and their deduplication identities on rollback.
    pass
