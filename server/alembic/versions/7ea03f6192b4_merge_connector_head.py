"""合并已部署的连接器迁移与主干迁移，保留两条升级路径。"""

revision = "7ea03f6192b4"
down_revision = ("6d9e2f5081a3", "f6a9c2e5b801")
branch_labels = None
depends_on = None


def upgrade() -> None:
    pass


def downgrade() -> None:
    pass
