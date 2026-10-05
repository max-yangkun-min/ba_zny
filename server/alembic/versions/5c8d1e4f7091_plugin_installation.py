"""记录 Go 插件调用的安装授权。"""
import sqlalchemy as sa
from alembic import op

revision = "5c8d1e4f7091"
down_revision = "4b7c0d3e6f90"
branch_labels = None
depends_on = None


def upgrade() -> None:
    if sa.inspect(op.get_bind()).has_table("plugin_installation"):
        return
    op.create_table(
        "plugin_installation",
        sa.Column("org_id", sa.Text(), nullable=False),
        sa.Column("owner_id", sa.Text(), nullable=False),
        sa.Column("plugin_id", sa.Text(), nullable=False),
        sa.Column("digest", sa.Text(), nullable=False),
        sa.Column("package_root", sa.Text(), nullable=True),
        sa.PrimaryKeyConstraint("org_id", "owner_id", "plugin_id"),
    )


def downgrade() -> None:
    op.drop_table("plugin_installation")
