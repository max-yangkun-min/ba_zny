"""用户连接器使用规则覆盖值，与凭据和连接生命周期独立。"""
import sqlalchemy as sa
from alembic import op

revision = "4a7d0e3f6b91"
down_revision = "e4269a1b2c3d"
branch_labels = None
depends_on = None


def upgrade() -> None:
    connection = op.get_bind()
    # Unversioned SQLite is normalized with current ORM metadata before it is
    # stamped at the legacy baseline. Preserve the table (and rule values) that
    # bootstrap already created; versioned PostgreSQL still creates it normally.
    if connection.dialect.name == "sqlite" and sa.inspect(connection).has_table("connector_rule_setting"):
        return
    op.create_table(
        "connector_rule_setting",
        sa.Column("org_id", sa.Text(), nullable=False),
        sa.Column("owner_id", sa.Text(), nullable=False),
        sa.Column("connector_id", sa.Text(), nullable=False),
        sa.Column("group_id", sa.Text(), nullable=False),
        sa.Column("value", sa.Text(), nullable=False),
        sa.PrimaryKeyConstraint("org_id", "owner_id", "connector_id", "group_id"),
        sa.CheckConstraint("value IN ('allow', 'ask', 'off')"),
    )


def downgrade() -> None:
    op.drop_table("connector_rule_setting")
