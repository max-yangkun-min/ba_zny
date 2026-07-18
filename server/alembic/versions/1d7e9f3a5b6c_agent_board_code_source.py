"""agent board project code source

Revision ID: 1d7e9f3a5b6c
Revises: f6a7b8c9d0e1
Create Date: 2026-07-18
"""

from collections.abc import Sequence
from urllib.parse import urlsplit, urlunsplit

import sqlalchemy as sa
from alembic import op

revision: str = "1d7e9f3a5b6c"
down_revision: str | None = "f6a7b8c9d0e1"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _sanitize_repo_url(repo_url: str) -> str:
    parsed = urlsplit(repo_url)
    if not parsed.scheme or (
        parsed.username is None and parsed.password is None
    ):
        return repo_url
    host = parsed.hostname or ""
    if ":" in host:
        host = f"[{host}]"
    if parsed.port is not None:
        host = f"{host}:{parsed.port}"
    if parsed.scheme == "ssh" and parsed.username:
        host = f"{parsed.username}@{host}"
    return urlunsplit((parsed.scheme, host, parsed.path, parsed.query, parsed.fragment))


def upgrade() -> None:
    bind = op.get_bind()
    existing = {
        column["name"]
        for column in sa.inspect(bind).get_columns("agent_board_project")
    }
    op.add_column(
        "agent_board_project",
        sa.Column(
            "code_source",
            sa.Text(),
            server_default="local_git",
            nullable=False,
        ),
    )
    op.add_column(
        "agent_board_project",
        sa.Column(
            "source_repo_url", sa.Text(), server_default="", nullable=False
        ),
    )
    if "gitea_repo" not in existing:
        return
    columns = ["id", "gitea_repo"]
    if "gitea_host" in existing:
        columns.append("gitea_host")
    rows = list(
        bind.execute(
            sa.text(f"SELECT {', '.join(columns)} FROM agent_board_project")
        ).mappings()
    )
    for row in rows:
        repo = str(row["gitea_repo"] or "").strip()
        if not repo:
            continue
        host = str(row.get("gitea_host") or "").strip().rstrip("/")
        source_url = repo if "://" in repo or repo.startswith("git@") else ""
        if not source_url and host:
            source_url = f"{host}/{repo}"
        source_url = _sanitize_repo_url(source_url or repo)
        bind.execute(
            sa.text(
                "UPDATE agent_board_project "
                "SET code_source='gitea', source_repo_url=:source_url WHERE id=:id"
            ),
            {"id": row["id"], "source_url": source_url},
        )


def downgrade() -> None:
    op.drop_column("agent_board_project", "source_repo_url")
    op.drop_column("agent_board_project", "code_source")
