"""Add the optional page URL to feedback threads.

用户提反馈时经常要说明"在哪个页面出的问题"。之前只能写在正文里，管理员还得自己
找那个页面。这里加一列存下来：可空，老数据保持 NULL，前端把 NULL 和空串都当作
"没填"。
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "f3d21c8a9b57"
down_revision = "c664aa450300"
branch_labels = None
depends_on = None


def upgrade() -> None:
    existing: set[str] = set()
    # SQLite 的旧库由 create_all 先按当前 metadata 建表，这一列可能已经在了。
    if not op.get_context().as_sql:
        existing = {
            column["name"]
            for column in sa.inspect(op.get_bind()).get_columns("feedback_thread")
        }
    if "page_url" not in existing:
        op.add_column(
            "feedback_thread", sa.Column("page_url", sa.Text(), nullable=True)
        )


def downgrade() -> None:
    op.drop_column("feedback_thread", "page_url")
