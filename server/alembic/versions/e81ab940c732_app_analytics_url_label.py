"""Store the published URL label alongside the deployment short ID."""

import sqlalchemy as sa
from alembic import op

revision = "e81ab940c732"
down_revision = "c4464b0a1b2c"
branch_labels = None
depends_on = None


def upgrade() -> None:
    if not op.get_context().as_sql:
        inspector = sa.inspect(op.get_bind())
        if not inspector.has_table("app_analytics_apps"):
            raise RuntimeError(f"{revision}: missing app_analytics_apps table")
        for column in inspector.get_columns("app_analytics_apps"):
            if column["name"] == "url_label":
                if not isinstance(column["type"], sa.Text) or not column["nullable"]:
                    raise RuntimeError(f"{revision}: app_analytics_apps.url_label must be nullable TEXT")
                return
    op.add_column("app_analytics_apps", sa.Column("url_label", sa.Text(), nullable=True))


def downgrade() -> None:
    # The other release branch may still use this shared column.
    pass
