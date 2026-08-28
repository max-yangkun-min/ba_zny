"""backfill legacy LLM call metrics

Revision ID: 4d8e91f2a6c3
Revises: 3c7a91e5d2b8
Create Date: 2026-08-27
"""

from datetime import datetime, timedelta, timezone

import sqlalchemy as sa
from alembic import op


revision: str = "4d8e91f2a6c3"
down_revision: str | None = "3c7a91e5d2b8"
branch_labels: str | None = None
depends_on: str | None = None

_METRICS_RETENTION_DAYS = 30


def upgrade() -> None:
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
            SELECT payload.id, payload.session_id, payload.loop_name,
                   payload.chat_run_id, payload.model,
                   COALESCE(payload.source, 'ui'), payload.finished_at,
                   payload.duration_ms, payload.error, payload.prompt_tokens,
                   payload.completion_tokens, payload.cached_tokens
            FROM llm_payloads AS payload
            WHERE payload.finished_at IS NOT NULL
              AND payload.finished_at >= :cutoff
              AND NOT EXISTS (
                  SELECT 1 FROM llm_call_metrics AS metric
                  WHERE metric.id = payload.id
              )
            """
        ).bindparams(cutoff=cutoff)
    )


def downgrade() -> None:
    # 回填行与升级后的正常指标结构相同，无法可靠区分，不在降级时删除业务数据。
    pass
