"""保存每个用户每个连接器的唯一认证连接。"""
import sqlalchemy as sa
from alembic import op

revision = "6d9e2f5081a3"
down_revision = "5c8d1e4f7091"
branch_labels = None
depends_on = None


def upgrade() -> None:
    if sa.inspect(op.get_bind()).has_table("connector_connection"):
        return
    op.create_table(
        "connector_connection",
        sa.Column("owner_id", sa.Text(), nullable=False),
        sa.Column("connector_id", sa.Text(), nullable=False),
        sa.Column("org_id", sa.Text(), nullable=False),
        sa.Column("package_digest", sa.Text(), nullable=False),
        sa.Column("config_revision", sa.BigInteger(), nullable=False),
        sa.Column("revision", sa.BigInteger(), nullable=False),
        sa.Column("status", sa.Text(), nullable=False),
        sa.Column("state_ciphertext", sa.Text(), nullable=False),
        sa.Column("account_label", sa.Text(), nullable=False),
        sa.Column("verified_at", sa.Text(), nullable=False),
        sa.PrimaryKeyConstraint("owner_id", "connector_id"),
    )


def downgrade() -> None:
    op.drop_table("connector_connection")
