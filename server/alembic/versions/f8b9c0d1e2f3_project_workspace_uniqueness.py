"""Enforce one software-factory project per runtime workspace."""

from __future__ import annotations

import json

import sqlalchemy as sa
from alembic import op


revision: str = "f8b9c0d1e2f3"
down_revision: str | None = "e7a8b9c0d1e2"
branch_labels: str | None = None
depends_on: str | None = None


def _backfill_runtime_bindings(connection: sa.Connection) -> None:
    projects = connection.execute(
        sa.text(
            """
            SELECT p.id, p.created_at
            FROM agent_board_project AS p
            WHERE NOT EXISTS (
                SELECT 1
                FROM agent_board_project_runtime AS r
                WHERE r.project_id = p.id
            )
            """
        )
    ).all()
    for project_id, created_at in projects:
        linked_runtime = connection.execute(
            sa.text(
                """
                SELECT sr.runtime_type, sr.daemon_id
                FROM agent_board_session AS bs
                LEFT JOIN session_runtime AS sr ON sr.session_id = bs.session_id
                WHERE bs.project_id = :project_id
                ORDER BY bs.created_at ASC
                LIMIT 1
                """
            ),
            {"project_id": project_id},
        ).first()
        runtime_type = (
            str(linked_runtime[0])
            if linked_runtime is not None and linked_runtime[0]
            else "sandbox"
        )
        daemon_id = (
            str(linked_runtime[1])
            if linked_runtime is not None and linked_runtime[1]
            else None
        )
        connection.execute(
            sa.text(
                """
                INSERT INTO agent_board_project_runtime
                    (project_id, runtime_type, daemon_id, bound_at)
                VALUES
                    (:project_id, :runtime_type, :daemon_id, :bound_at)
                """
            ),
            {
                "project_id": project_id,
                "runtime_type": runtime_type,
                "daemon_id": daemon_id,
                "bound_at": str(created_at),
            },
        )


def _backfill_workspace_keys(connection: sa.Connection) -> None:
    rows = connection.execute(
        sa.text(
            """
            SELECT p.id, p.workspace_path, r.runtime_type, r.daemon_id
            FROM agent_board_project AS p
            JOIN agent_board_project_runtime AS r ON r.project_id = p.id
            """
        )
    ).all()
    for project_id, workspace_path, runtime_type, daemon_id in rows:
        scope = f"daemon:{daemon_id or ''}" if runtime_type == "daemon" else "sandbox"
        workspace_key = json.dumps(
            [scope, workspace_path],
            ensure_ascii=False,
            separators=(",", ":"),
        )
        connection.execute(
            sa.text(
                "UPDATE agent_board_project "
                "SET workspace_key = :workspace_key WHERE id = :project_id"
            ),
            {"workspace_key": workspace_key, "project_id": project_id},
        )


def upgrade() -> None:
    op.add_column(
        "agent_board_project",
        sa.Column("workspace_key", sa.Text(), nullable=True),
    )
    connection = op.get_bind()
    _backfill_runtime_bindings(connection)
    _backfill_workspace_keys(connection)
    with op.batch_alter_table("agent_board_project") as batch:
        batch.alter_column(
            "workspace_key",
            existing_type=sa.Text(),
            nullable=False,
        )
    op.create_index(
        "uq_agent_board_project_workspace",
        "agent_board_project",
        ["user_id", "workspace_key"],
        unique=True,
    )


def downgrade() -> None:
    op.drop_index(
        "uq_agent_board_project_workspace",
        table_name="agent_board_project",
    )
    op.drop_column("agent_board_project", "workspace_key")
