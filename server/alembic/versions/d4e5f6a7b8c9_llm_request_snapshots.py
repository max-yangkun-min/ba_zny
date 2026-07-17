"""split LLM request snapshots from append-only metrics

Revision ID: d4e5f6a7b8c9
Revises: a1b2c3d4e5f7
Create Date: 2026-07-16
"""

from typing import Sequence

import sqlalchemy as sa
from alembic import op


revision: str = "d4e5f6a7b8c9"
down_revision: str | None = "a1b2c3d4e5f7"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "llm_payloads",
        sa.Column("loop_name", sa.Text(), server_default="root", nullable=False),
    )
    op.add_column("llm_payloads", sa.Column("request_url", sa.Text(), nullable=True))
    op.execute(
        """
        DELETE FROM llm_payloads AS old
        WHERE EXISTS (
            SELECT 1 FROM llm_payloads AS newer
            WHERE newer.session_id = old.session_id
              AND (
                  newer.seq > old.seq
                  OR (newer.seq = old.seq AND newer.id > old.id)
              )
        )
        """
    )
    op.create_index(
        "uq_payloads_session_loop",
        "llm_payloads",
        ["session_id", "loop_name"],
        unique=True,
    )
    op.create_table(
        "llm_call_metrics",
        sa.Column("id", sa.Text(), nullable=False),
        sa.Column("session_id", sa.Text(), nullable=False),
        sa.Column("loop_name", sa.Text(), nullable=False),
        sa.Column("chat_run_id", sa.Text(), nullable=True),
        sa.Column("model", sa.Text(), nullable=False),
        sa.Column("source", sa.Text(), server_default="ui", nullable=False),
        sa.Column("finished_at", sa.Text(), nullable=False),
        sa.Column("duration_ms", sa.Integer(), nullable=True),
        sa.Column("error", sa.Text(), nullable=True),
        sa.Column("prompt_tokens", sa.Integer(), nullable=True),
        sa.Column("completion_tokens", sa.Integer(), nullable=True),
        sa.Column("cached_tokens", sa.Integer(), nullable=True),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "idx_llm_call_metrics_finished",
        "llm_call_metrics",
        ["finished_at"],
        unique=False,
    )
    op.create_index(
        "idx_llm_call_metrics_session",
        "llm_call_metrics",
        ["session_id", "finished_at"],
        unique=False,
    )


def downgrade() -> None:
    op.drop_index("idx_llm_call_metrics_session", table_name="llm_call_metrics")
    op.drop_index("idx_llm_call_metrics_finished", table_name="llm_call_metrics")
    op.drop_table("llm_call_metrics")
    op.drop_index("uq_payloads_session_loop", table_name="llm_payloads")
    op.drop_column("llm_payloads", "request_url")
    op.drop_column("llm_payloads", "loop_name")
