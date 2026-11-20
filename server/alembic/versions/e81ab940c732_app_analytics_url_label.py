"""Store the published URL label alongside the deployment short ID."""

import sqlalchemy as sa
from alembic import op

revision = "e81ab940c732"
down_revision = "c4464b0a1b2c"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Legacy SQLite bootstrap may create the table from current models before
    # stamping its historical revision.
    context = op.get_context()
    if context.dialect.name == "sqlite" and not context.as_sql:
        columns = sa.inspect(op.get_bind()).get_columns("app_analytics_apps")
        if any(column["name"] == "url_label" for column in columns):
            return
    op.add_column("app_analytics_apps", sa.Column("url_label", sa.Text(), nullable=True))


def downgrade() -> None:
    op.drop_column("app_analytics_apps", "url_label")
