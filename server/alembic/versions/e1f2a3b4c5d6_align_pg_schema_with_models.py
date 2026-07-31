"""align pg schema with current orm models

Revision ID: e1f2a3b4c5d6
Revises: d0e1f2a3b4c5
Create Date: 2026-07-31
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op


revision: str = "e1f2a3b4c5d6"
down_revision: str | None = "d0e1f2a3b4c5"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _columns(table_name: str) -> set[str]:
    bind = op.get_bind()
    return {column["name"] for column in sa.inspect(bind).get_columns(table_name)}


def _add_column_if_missing(table_name: str, column: sa.Column) -> None:
    if column.name not in _columns(table_name):
        op.add_column(table_name, column)


def _drop_column_if_exists(table_name: str, column_name: str) -> None:
    if column_name in _columns(table_name):
        op.drop_column(table_name, column_name)


def upgrade() -> None:
    _add_column_if_missing("users", sa.Column("display_name", sa.Text(), nullable=True))

    # These columns were kept only for old Gitea/import bookkeeping. Current
    # project Git state is read from the workspace repository itself, so the ORM
    # no longer declares them. Drop defensively because some environments already
    # removed code_source/source_repo_url in d3e4f5a6b7c8.
    for column_name in (
        "gitea_host",
        "gitea_pat",
        "gitea_repo",
        "code_source",
        "source_repo_url",
    ):
        _drop_column_if_exists("agent_board_project", column_name)


def downgrade() -> None:
    _drop_column_if_exists("users", "display_name")
    _add_column_if_missing(
        "agent_board_project",
        sa.Column("gitea_host", sa.Text(), nullable=False, server_default=""),
    )
    _add_column_if_missing(
        "agent_board_project",
        sa.Column("gitea_pat", sa.Text(), nullable=False, server_default=""),
    )
    _add_column_if_missing(
        "agent_board_project",
        sa.Column("gitea_repo", sa.Text(), nullable=False, server_default=""),
    )
    _add_column_if_missing(
        "agent_board_project",
        sa.Column("code_source", sa.Text(), nullable=False, server_default="local_git"),
    )
    _add_column_if_missing(
        "agent_board_project",
        sa.Column("source_repo_url", sa.Text(), nullable=False, server_default=""),
    )
