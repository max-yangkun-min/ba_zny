"""Index personal and BizRole candidates for root memory recall."""

from alembic import op

revision = "f4885a1b2c3d"
down_revision = "f4706c1c2d3e"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Legacy SQLite bootstrap can create these indexes before stamping Alembic.
    op.create_index(
        "ix_memories_recall_role", "memories",
        ["record_type", "scope", "owner", "created_at", "id"], if_not_exists=True,
    )
    op.create_index(
        "ix_memories_recall_user", "memories",
        ["record_type", "scope", "owner", "user_id", "created_at", "id"], if_not_exists=True,
    )


def downgrade() -> None:
    op.drop_index("ix_memories_recall_user", table_name="memories")
    op.drop_index("ix_memories_recall_role", table_name="memories")
