"""Store the context window used to compact personal model conversations."""

from alembic import op
import sqlalchemy as sa

revision = "c661aa450300"
down_revision = "c660aa450300"
branch_labels = None
depends_on = None


def upgrade():
    if not op.get_context().as_sql:
        columns = sa.inspect(op.get_bind()).get_columns("personal_models")
        if any(column["name"] == "context_window" for column in columns):
            return
    op.add_column(
        "personal_models",
        sa.Column("context_window", sa.Integer(), nullable=False, server_default="8192"),
    )


def downgrade():
    op.drop_column("personal_models", "context_window")
