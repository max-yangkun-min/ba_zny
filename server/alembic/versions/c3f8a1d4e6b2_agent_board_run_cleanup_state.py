"""record the runner run id and the cleanup state of a board run

Two gaps in the cleanup recovery path, both of which `cleaned_at` alone could
not express.

`runner_run_id` is the missing fence. Cleaning up a run means stopping its
session's background work and deleting its worktree, and both are destructive to
whatever is in that session *now*. The recovery path only had the session id, so
it could not tell "the session has moved on to a new turn" from "this run is
still the last thing that happened there" — it had to either delete
unconditionally or never retry. Recording which run the board started makes the
comparison possible: a newer run in the history means this cleanup is stale.

`cleanup_state` replaces the NULL / not-NULL reading of `cleaned_at` with the
states that actually occur. A run can be settled and not cleaned yet (`pending`),
be cleaned by a process that died halfway (`running`), need a teardown that must
not happen any more because the session moved on (`blocked`), or be finished
(`done`). With a single timestamp, three of those look the same and the scan can
only retry everything or nothing.

`cleaned_at` stays as the completion timestamp for `done`; it is what readers
already understand and there is no reason to make them parse a state.

Revision ID: c3f8a1d4e6b2
Revises: b7d4e2f9a1c3
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "c3f8a1d4e6b2"
down_revision: str | None = "b7d4e2f9a1c3"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

CLEANUP_STATES = ("pending", "running", "blocked", "done")


def _columns() -> set[str]:
    inspector = sa.inspect(op.get_bind())
    if "agent_board_task_run" not in inspector.get_table_names():
        return set()
    return {column["name"] for column in inspector.get_columns("agent_board_task_run")}


def upgrade() -> None:
    columns = _columns()
    if "runner_run_id" not in columns:
        op.add_column(
            "agent_board_task_run",
            sa.Column("runner_run_id", sa.Text(), nullable=True),
        )
    if "cleanup_state" in columns:
        return
    op.add_column(
        "agent_board_task_run",
        sa.Column("cleanup_state", sa.Text(), nullable=False, server_default="pending"),
    )
    op.add_column(
        "agent_board_task_run",
        sa.Column("cleanup_lease_until", sa.Text(), nullable=True),
    )
    op.add_column(
        "agent_board_task_run",
        sa.Column(
            "cleanup_attempts", sa.Integer(), nullable=False, server_default="0",
        ),
    )
    op.create_index(
        "idx_agent_board_task_run_cleanup_state",
        "agent_board_task_run",
        ["cleanup_state"],
    )
    # Rows that already finished cleaning must not be picked up as pending work.
    # `cleaned_at` was written exactly once, when the teardown completed, so a
    # non-NULL value is that fact under the old scheme.
    op.execute(sa.text(
        "UPDATE agent_board_task_run SET cleanup_state = 'done' "
        "WHERE cleaned_at IS NOT NULL"
    ))
    # Terminal rows with no teardown recorded are what the scan is for. They keep
    # the 'pending' default, which is now what the scan selects on.


def downgrade() -> None:
    columns = _columns()
    if "cleanup_state" in columns:
        op.drop_index(
            "idx_agent_board_task_run_cleanup_state",
            table_name="agent_board_task_run",
        )
        op.drop_column("agent_board_task_run", "cleanup_attempts")
        op.drop_column("agent_board_task_run", "cleanup_lease_until")
        op.drop_column("agent_board_task_run", "cleanup_state")
    if "runner_run_id" in columns:
        op.drop_column("agent_board_task_run", "runner_run_id")
