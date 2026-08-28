"""split LLM request snapshots from append-only metrics

Revision ID: d4e5f6a7b8c9
Revises: e5f6a7b8c9d0
Create Date: 2026-07-16
"""

from datetime import datetime, timedelta, timezone
from typing import Sequence

import sqlalchemy as sa
from alembic import op


revision: str = "d4e5f6a7b8c9"
down_revision: str | None = "e5f6a7b8c9d0"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_METRICS_RETENTION_DAYS = 30


def upgrade() -> None:
    op.add_column(
        "llm_payloads",
        sa.Column("loop_name", sa.Text(), server_default="root", nullable=False),
    )
    op.add_column("llm_payloads", sa.Column("request_url", sa.Text(), nullable=True))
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
    cutoff = (
        datetime.now(timezone.utc) - timedelta(days=_METRICS_RETENTION_DAYS)
    ).isoformat()
    op.execute(
        sa.text(
            """
            INSERT INTO llm_call_metrics
            (id, session_id, loop_name, chat_run_id, model, source,
             finished_at, duration_ms, error, prompt_tokens,
             completion_tokens, cached_tokens)
            SELECT id, session_id, loop_name, chat_run_id, model,
                   COALESCE(source, 'ui'), finished_at, duration_ms, error,
                   prompt_tokens, completion_tokens, cached_tokens
            FROM llm_payloads
            WHERE finished_at IS NOT NULL AND finished_at >= :cutoff
            """
        ).bindparams(cutoff=cutoff)
    )
    # llm_payloads 从旧的逐调用日志收敛为每个 agent 的最新调试快照；统计指标必须
    # 在删除旧行之前复制到 append-only 表，否则升级前曲线会不可恢复地丢失。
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


def downgrade() -> None:
    op.drop_index("idx_llm_call_metrics_session", table_name="llm_call_metrics")
    op.drop_index("idx_llm_call_metrics_finished", table_name="llm_call_metrics")
    op.drop_table("llm_call_metrics")
    op.drop_index("uq_payloads_session_loop", table_name="llm_payloads")
    op.drop_column("llm_payloads", "request_url")
    op.drop_column("llm_payloads", "loop_name")
