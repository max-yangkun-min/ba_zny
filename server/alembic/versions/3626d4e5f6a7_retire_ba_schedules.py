"""Preserve BA schedules; retirement was superseded by restoration (#4269)."""

revision = "3626d4e5f6a7"
down_revision = "3535a1b2c3d4"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Superseded by BA schedule restoration: preserve tasks on direct upgrades.
    pass


def downgrade() -> None:
    pass
