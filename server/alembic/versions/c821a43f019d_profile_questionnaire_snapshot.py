"""Save questionnaire meaning with each user's answers, without rewriting old rows."""

from alembic import op
import sqlalchemy as sa

revision = "c821a43f019d"
down_revision = "a2c5e8f1b403"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Legacy SQLite bootstrap may create missing tables from current metadata.
    if not op.get_context().as_sql:
        columns = {column["name"] for column in sa.inspect(op.get_bind()).get_columns("user_profiles")}
        if "questionnaire_response" in columns:
            return
    op.add_column(
        "user_profiles", sa.Column("questionnaire_response", sa.Text(), nullable=True)
    )


def downgrade() -> None:
    op.drop_column("user_profiles", "questionnaire_response")
