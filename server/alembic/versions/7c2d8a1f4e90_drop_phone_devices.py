"""Keep legacy phone registrations after switching to daemon devices."""

import sqlalchemy as sa
from alembic import op

revision: str = "7c2d8a1f4e90"
down_revision: str | None = "f4328a1b2c3d"
branch_labels: str | None = None
depends_on: str | None = None


def _table_exists(name: str) -> bool:
    return sa.inspect(op.get_bind()).has_table(name)


def upgrade() -> None:
    # Keep historical data available for the expand-only upgrade.
    pass


def downgrade() -> None:
    if not _table_exists("phone_devices"):
        op.create_table(
            "phone_devices",
            sa.Column("id", sa.Text(), nullable=False),
            sa.Column("user_id", sa.Text(), nullable=False),
            sa.Column("serial", sa.Text(), nullable=False),
            sa.Column("label", sa.Text(), nullable=False),
            sa.Column("model", sa.Text(), nullable=True),
            sa.Column("android_version", sa.Text(), nullable=True),
            sa.Column("session_id", sa.Text(), nullable=True),
            sa.Column("enabled_at", sa.Text(), nullable=True),
            sa.Column("created_at", sa.Text(), nullable=False),
            sa.Column("last_seen_at", sa.Text(), nullable=True),
            sa.PrimaryKeyConstraint("id", name="pk_phone_devices"),
            sa.UniqueConstraint("user_id", "serial", name="uq_phone_devices_user_serial"),
        )
        op.create_index("idx_phone_devices_user", "phone_devices", ["user_id"])
        op.create_index("idx_phone_devices_session", "phone_devices", ["session_id"])
