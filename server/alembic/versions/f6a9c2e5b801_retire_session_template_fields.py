"""Retire session template fields after preserving Solution identities."""

import json

import sqlalchemy as sa
from alembic import op

revision = "f6a9c2e5b801"
down_revision = "5c8d1e4f7091"
branch_labels = None
depends_on = None

_RETIRED_COLUMNS = ("template_id", "primary_skill_id", "bound_skill_id", "entry_type")


def upgrade() -> None:
    connection = op.get_bind()
    # Older unversioned SQLite databases may never have had these columns.
    columns = {
        column["name"] for column in sa.inspect(connection).get_columns("sessions")
    }
    sessions = sa.table(
        "sessions",
        sa.column("solution_id", sa.Text()),
        sa.column("solution_identity_json", sa.Text()),
        sa.column("biz_role_id", sa.Text()),
    )
    fallback = json.dumps(
        {
            "solution_id": "general_chat",
            "source_ref": {"source": "builtin", "name": "general_chat"},
        },
        sort_keys=True,
        separators=(",", ":"),
    )
    missing_identity = sa.or_(
        sessions.c.solution_identity_json.is_(None),
        sessions.c.solution_identity_json == "",
    )
    plain_or_retired = sa.or_(
        sessions.c.solution_id.is_(None),
        sessions.c.solution_id.in_(
            ("", "default", "software_factory", "vibe-coding-v2")
        ),
    )
    # The old skill-editor template represents an active builtin Solution.
    # Preserve that feature without retaining its template alias at runtime.
    if "template_id" in columns:
        sessions.append_column(sa.column("template_id", sa.Text()))
        skill_editor = sessions.c.template_id == "skill_editor"
        connection.execute(
            sessions.update()
            .where(sa.and_(missing_identity, plain_or_retired, skill_editor))
            .values(
                solution_id=None,
                solution_identity_json=json.dumps(
                    {
                        "solution_id": "skill_editor",
                        "source_ref": {"source": "builtin", "name": "skill_editor"},
                    },
                    sort_keys=True,
                    separators=(",", ":"),
                ),
                biz_role_id=sa.func.coalesce(sessions.c.biz_role_id, "default"),
            )
        )
    # Structured identities are authoritative. Active legacy Solution IDs stay
    # for the existing filesystem-aware identity migration (including snapshots).
    connection.execute(
        sessions.update()
        .where(sa.and_(missing_identity, plain_or_retired))
        .values(
            solution_id=None,
            solution_identity_json=fallback,
            biz_role_id="default",
        )
    )
    # Native DROP COLUMN avoids rebuilding the referenced sessions table and
    # preserves its indexes, inbound foreign keys, and row identities on SQLite.
    for name in _RETIRED_COLUMNS:
        if name in columns:
            op.drop_column("sessions", name)


def downgrade() -> None:
    for name in _RETIRED_COLUMNS:
        op.add_column("sessions", sa.Column(name, sa.Text(), nullable=True))
