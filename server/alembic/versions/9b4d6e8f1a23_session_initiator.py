"""Record session initiator and recover it from existing root call records."""
import sqlalchemy as sa
from alembic import op

revision = "9b4d6e8f1a23"
down_revision = "8f3c6d2a9b41"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("sessions", sa.Column("initiator", sa.Text(), nullable=True))
    # Migration runs once. Only sessions with recorded root calls are classified;
    # missing history stays unknown and remains visible in the sidebar.
    op.execute("""
        UPDATE sessions SET initiator = COALESCE((
            SELECT source FROM llm_call_metrics
            WHERE session_id = sessions.id AND loop_name = 'root'
              AND source IN ('ui', 'sdk')
            ORDER BY finished_at, id LIMIT 1
        ), 'unknown') WHERE initiator IS NULL
    """)


def downgrade() -> None:
    op.drop_column("sessions", "initiator")
