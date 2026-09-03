"""Add ordinary chat projects and optional session association."""
from __future__ import annotations
import sqlalchemy as sa
from alembic import op

revision = "1a2b3c4d5e6f"
down_revision = "3d4e5f6a7b8c"
branch_labels = None
depends_on = None

def upgrade() -> None:
    op.create_table("chat_projects", sa.Column("id", sa.Text(), nullable=False), sa.Column("user_id", sa.Text(), nullable=False), sa.Column("name", sa.Text(), nullable=False), sa.Column("instructions", sa.Text(), nullable=False, server_default=""), sa.Column("created_at", sa.Text(), nullable=False), sa.Column("updated_at", sa.Text(), nullable=False), sa.PrimaryKeyConstraint("id"))
    op.create_index("idx_chat_projects_user_updated", "chat_projects", ["user_id", "updated_at"])
    op.add_column("sessions", sa.Column("chat_project_id", sa.Text(), nullable=True))
    op.create_index("idx_sessions_chat_project", "sessions", ["chat_project_id"])

def downgrade() -> None:
    op.drop_index("idx_sessions_chat_project", table_name="sessions")
    op.drop_column("sessions", "chat_project_id")
    op.drop_index("idx_chat_projects_user_updated", table_name="chat_projects")
    op.drop_table("chat_projects")
