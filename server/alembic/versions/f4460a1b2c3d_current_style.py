"""Keep existing users on the full style when styles are introduced."""
from alembic import op
import sqlalchemy as sa

revision = "f4460a1b2c3d"
down_revision = "f3d21c8a9b57"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # The existing Alembic startup lock runs this revision once. Only fill gaps:
    # users created after this revision intentionally default to clean.
    op.execute(sa.text("""
        INSERT INTO user_preferences (user_id, "key", value)
        SELECT id, 'style.current', 'full' FROM users WHERE true
        ON CONFLICT (user_id, "key") DO NOTHING
    """))


def downgrade() -> None:
    # Retain the user's choice across application rollback.
    pass
