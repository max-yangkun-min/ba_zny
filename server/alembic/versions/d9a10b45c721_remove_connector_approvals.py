"""Keep the retired connector approval schema."""

revision = "d9a10b45c721"
down_revision = "b471e0a31d29"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Keep historical data available for the expand-only upgrade.
    pass


def downgrade() -> None:
    raise NotImplementedError("Removed confirmations cannot be restored")
