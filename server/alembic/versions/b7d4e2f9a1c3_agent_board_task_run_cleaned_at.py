"""record when a board run's teardown finished

Cleanup used to be resumable by reading the runner waiter row: a run whose
waiter was marked settled but not yet cleaned was exactly "settled, cleanup
pending". That row is being retired in favour of settling through the business
state, so the same fact needs a home on the run itself.

Revision ID: b7d4e2f9a1c3
Revises: b5583d1b2c3d
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "b7d4e2f9a1c3"
down_revision: str | None = "b5583d1b2c3d"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _columns() -> set[str]:
    inspector = sa.inspect(op.get_bind())
    if "agent_board_task_run" not in inspector.get_table_names():
        return set()
    return {column["name"] for column in inspector.get_columns("agent_board_task_run")}


def upgrade() -> None:
    if "cleaned_at" in _columns():
        return
    op.add_column(
        "agent_board_task_run",
        sa.Column("cleaned_at", sa.Text(), nullable=True),
    )
    # Existing terminal rows predate the sentinel. NULL means "settled, not yet
    # cleaned", so leaving them NULL would make the first startup treat every
    # historical run as an interrupted cleanup and tear down sessions that
    # finished long ago. They carry no pending work to resume, so record them as
    # already cleaned at migration time.
    op.execute(
        sa.text(
            "UPDATE agent_board_task_run SET cleaned_at = updated_at "
            "WHERE state IN ('succeeded','failed','stopped') AND cleaned_at IS NULL"
        )
    )


def downgrade() -> None:
    if "cleaned_at" in _columns():
        op.drop_column("agent_board_task_run", "cleaned_at")
