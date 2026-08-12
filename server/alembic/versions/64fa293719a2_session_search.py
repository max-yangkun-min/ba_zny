"""add rebuildable session search projections

Revision ID: 64fa293719a2
Revises: 63fa293719a1
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "64fa293719a2"
down_revision: str | None = "6a7b8c9d0e1f"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "session_search_documents",
        sa.Column("session_id", sa.Text(), nullable=False),
        sa.Column("user_id", sa.Text(), nullable=False),
        sa.Column("body", sa.Text(), nullable=False),
        sa.Column(
            "history_signature",
            sa.Text(),
            server_default="",
            nullable=False,
        ),
        sa.Column("indexed_at", sa.Text(), nullable=False),
        sa.ForeignKeyConstraint(["session_id"], ["sessions.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("session_id"),
    )
    op.create_index(
        "ix_session_search_documents_user",
        "session_search_documents",
        ["user_id"],
    )
    op.create_table(
        "session_search_file_indexes",
        sa.Column("session_id", sa.Text(), nullable=False),
        sa.Column("user_id", sa.Text(), nullable=False),
        sa.Column("indexed_at", sa.Text(), nullable=False),
        sa.ForeignKeyConstraint(["session_id"], ["sessions.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("session_id"),
    )
    op.create_table(
        "session_search_files",
        sa.Column("session_id", sa.Text(), nullable=False),
        sa.Column("path", sa.Text(), nullable=False),
        sa.Column("user_id", sa.Text(), nullable=False),
        sa.Column("name", sa.Text(), nullable=False),
        sa.Column("updated_at", sa.Text(), nullable=False),
        sa.ForeignKeyConstraint(["session_id"], ["sessions.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("session_id", "path"),
    )
    op.create_index("ix_session_search_files_user", "session_search_files", ["user_id"])


def downgrade() -> None:
    op.drop_index("ix_session_search_files_user", table_name="session_search_files")
    op.drop_table("session_search_files")
    op.drop_table("session_search_file_indexes")
    op.drop_index(
        "ix_session_search_documents_user", table_name="session_search_documents"
    )
    op.drop_table("session_search_documents")
