"""加密存储插件全局配置和个人凭据。"""
import sqlalchemy as sa
from alembic import op

revision = "4b7c0d3e6f90"
down_revision = "c4e7a0b3d625"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # SQLite bootstrap creates current metadata before advancing the migration chain.
    if sa.inspect(op.get_bind()).has_table("plugin_configuration"):
        return
    op.create_table(
        "plugin_configuration",
        sa.Column("org_id", sa.Text(), nullable=False),
        sa.Column("owner_id", sa.Text(), nullable=False),
        sa.Column("plugin_id", sa.Text(), nullable=False),
        sa.Column("scope", sa.Text(), nullable=False),
        sa.Column("ciphertext", sa.Text(), nullable=False),
        sa.Column("revision", sa.BigInteger(), nullable=False),
        sa.Column("status", sa.Text(), nullable=False),
        sa.PrimaryKeyConstraint("org_id", "owner_id", "plugin_id", "scope"),
        sa.CheckConstraint("scope IN ('global', 'personal')"),
    )


def downgrade() -> None:
    # 回退镜像保留新表及凭据，避免用户重新填写。
    pass
