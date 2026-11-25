"""Keep the retired session and project runtime tables."""

revision = "3641a1b2c3d4"
down_revision = "3626d4e5f6a7"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Keep historical data available for the expand-only upgrade.
    pass


def downgrade() -> None:
    raise RuntimeError("Execution-environment selection has been retired")
