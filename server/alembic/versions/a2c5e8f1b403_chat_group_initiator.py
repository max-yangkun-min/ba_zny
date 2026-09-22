"""Record the creation source of chat groups."""
import sqlalchemy as sa
from alembic import op

revision = "a2c5e8f1b403"
down_revision = "9e4b7c1d5a62"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("chat_groups", sa.Column("initiator", sa.Text(), nullable=True))
    # Historical creation sources were not recorded. Only classify nonempty
    # groups whose members are all explicitly SDK-initiated.
    op.execute("""
        UPDATE chat_groups SET initiator = 'sdk'
        WHERE initiator IS NULL
          AND EXISTS (
              SELECT 1 FROM sessions WHERE chat_group_id = chat_groups.id
          )
          AND NOT EXISTS (
              SELECT 1 FROM sessions WHERE chat_group_id = chat_groups.id
                AND (initiator IS NULL OR initiator <> 'sdk')
          )
    """)


def downgrade() -> None:
    op.drop_column("chat_groups", "initiator")
