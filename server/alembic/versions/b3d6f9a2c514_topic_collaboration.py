"""Topic members, tasks and platform asset metadata."""

from alembic import op
import sqlalchemy as sa

revision = "b3d6f9a2c514"
down_revision = "a2c5e8f1b403"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "chat_group_member",
        sa.Column(
            "group_id",
            sa.Text(),
            sa.ForeignKey("chat_groups.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("user_id", sa.Text(), primary_key=True),
        sa.Column("role", sa.Text(), nullable=False),
        sa.Column("added_by", sa.Text(), nullable=False),
        sa.Column("added_at", sa.Text(), nullable=False),
        sa.CheckConstraint(
            "role IN ('owner', 'editor', 'viewer')", name="ck_topic_member_role"
        ),
    )
    op.create_index(
        "idx_topic_member_user", "chat_group_member", ["user_id", "group_id"]
    )
    op.create_index(
        "idx_topic_single_owner",
        "chat_group_member",
        ["group_id"],
        unique=True,
        postgresql_where=sa.text("role = 'owner'"),
        sqlite_where=sa.text("role = 'owner'"),
    )
    # db._run_alembic_upgrade holds the cross-process PG advisory migration lock.
    # This is a one-time INSERT only; startup never rewrites creator permissions.
    op.execute("""
        INSERT INTO chat_group_member (group_id, user_id, role, added_by, added_at)
        SELECT id, user_id, 'owner', user_id, created_at FROM chat_groups
        WHERE NOT EXISTS (SELECT 1 FROM chat_group_member WHERE group_id = chat_groups.id)
        ON CONFLICT DO NOTHING
    """)
    op.create_table(
        "chat_group_task",
        sa.Column("id", sa.Text(), primary_key=True),
        sa.Column(
            "group_id",
            sa.Text(),
            sa.ForeignKey("chat_groups.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("number", sa.Integer(), nullable=False),
        sa.Column("title", sa.Text(), nullable=False),
        sa.Column("description", sa.Text(), nullable=False, server_default=""),
        sa.Column("owner_user_id", sa.Text(), nullable=False),
        sa.Column("due_date", sa.Text(), nullable=True),
        sa.Column("status", sa.Text(), nullable=False, server_default="todo"),
        sa.Column("session_id", sa.Text(), nullable=True),
        sa.Column("created_by", sa.Text(), nullable=False),
        sa.Column("created_at", sa.Text(), nullable=False),
        sa.Column("updated_at", sa.Text(), nullable=False),
        sa.UniqueConstraint("group_id", "number", name="uq_topic_task_number"),
        sa.CheckConstraint(
            "status IN ('todo', 'doing', 'done')", name="ck_topic_task_status"
        ),
    )
    op.create_table(
        "chat_group_asset",
        sa.Column(
            "group_id",
            sa.Text(),
            sa.ForeignKey("chat_groups.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("path", sa.Text(), primary_key=True),
        sa.Column("size", sa.Integer(), nullable=False),
        sa.Column("sha256", sa.Text(), nullable=False),
        sa.Column("submitted_by", sa.Text(), nullable=False),
        sa.Column("session_id", sa.Text(), nullable=True),
        sa.Column("message", sa.Text(), nullable=False, server_default=""),
        sa.Column("updated_at", sa.Text(), nullable=False),
    )


def downgrade() -> None:
    op.drop_table("chat_group_asset")
    op.drop_table("chat_group_task")
    op.drop_table("chat_group_member")
