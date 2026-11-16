"""Store user-owned model connections and their encrypted keys."""

from alembic import op
import sqlalchemy as sa

revision = "c660aa450300"
down_revision = "b7d4e2f9a1c3"
branch_labels = None
depends_on = None


def upgrade():
    # Legacy SQLite bootstrap creates missing tables from current metadata.
    if not op.get_context().as_sql and sa.inspect(op.get_bind()).has_table("personal_models"):
        return
    op.create_table(
        "personal_models",
        sa.Column("user_id", sa.Text(), primary_key=True),
        sa.Column("id", sa.Text(), primary_key=True),
        sa.Column("base_url", sa.Text(), nullable=False),
        sa.Column("model", sa.Text(), nullable=False),
        sa.Column("encrypted_key", sa.LargeBinary(), nullable=False),
    )


def downgrade():
    op.drop_table("personal_models")
