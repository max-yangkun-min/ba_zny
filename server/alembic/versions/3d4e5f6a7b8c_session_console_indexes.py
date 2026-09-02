"""add indexes used by the administrator session console"""

from alembic import op


revision = "3d4e5f6a7b8c"
down_revision = "2c3d4e5f6a7"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_index(
        "idx_sessions_user_updated",
        "sessions",
        ["user_id", "updated_at"],
    )
    op.create_index(
        "idx_sessions_status_updated",
        "sessions",
        ["status", "updated_at"],
    )


def downgrade() -> None:
    op.drop_index("idx_sessions_status_updated", table_name="sessions")
    op.drop_index("idx_sessions_user_updated", table_name="sessions")
