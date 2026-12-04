"""Record which runtime a session runs in.

A lite session reads and writes files but has no container, so it must not be
offered the sandbox tools, and a resumed run must keep the environment it started
in. Both need the choice to be durable, which is what this column is.

The default is ``sandbox`` because every existing row was created by the sandbox
runtime. That also makes the backfill unnecessary: the default is the correct
answer for every historical session.
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "a1c4e7f2b930"
down_revision = "f4707a1c2d3e"
branch_labels = None
depends_on = None


def upgrade() -> None:
    existing = set()
    if not op.get_context().as_sql:
        existing = {
            column["name"]
            for column in sa.inspect(op.get_bind()).get_columns("sessions")
        }
    if "runtime_kind" not in existing:
        op.add_column(
            "sessions",
            sa.Column(
                "runtime_kind",
                sa.Text(),
                server_default="sandbox",
                nullable=False,
            ),
        )


def downgrade() -> None:
    if not op.get_context().as_sql:
        existing = {
            column["name"]
            for column in sa.inspect(op.get_bind()).get_columns("sessions")
        }
        if "runtime_kind" not in existing:
            return
    op.drop_column("sessions", "runtime_kind")
