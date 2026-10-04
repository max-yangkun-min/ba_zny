"""move LLM request bodies out of the database

请求正文改存 ``workspace/.payloads`` 下的文件（见
``host/sessions/_payload_bodies.py``）。表里只留列表视图要用的两个计数，
``request_body_json`` 放宽为可空并停止写入——它每轮重写全量消息历史，
把主库 WAL 顶到追不上 checkpoint。老行的正文留在原地，详情页仍回落读它。

Revision ID: cacf876603f4
Revises: a1c2e3f40517
Create Date: 2026-09-10
"""

from typing import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "cacf876603f4"
down_revision: str | None = "a1c2e3f40517"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "llm_payloads",
        sa.Column("message_count", sa.Integer(), nullable=True),
    )
    op.add_column(
        "llm_payloads",
        sa.Column("tools_count", sa.Integer(), nullable=True),
    )
    with op.batch_alter_table("llm_payloads") as batch:
        batch.alter_column(
            "request_body_json",
            existing_type=sa.Text(),
            nullable=True,
        )


def downgrade() -> None:
    # 回滚只恢复约束形态。正文在文件里，这里没有可回填的来源，
    # 因此先把仍为 NULL 的行填成空对象，避免 NOT NULL 直接失败。
    op.execute(
        "UPDATE llm_payloads SET request_body_json = '{}' "
        "WHERE request_body_json IS NULL"
    )
    with op.batch_alter_table("llm_payloads") as batch:
        batch.alter_column(
            "request_body_json",
            existing_type=sa.Text(),
            nullable=False,
        )
    op.drop_column("llm_payloads", "tools_count")
    op.drop_column("llm_payloads", "message_count")
