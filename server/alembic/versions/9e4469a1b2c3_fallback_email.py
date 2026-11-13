"""BA-owned platform email identity and frozen delivery receipts."""
from alembic import op
import sqlalchemy as sa

revision = "9e4469a1b2c3"
down_revision = "7c2d8a1f4e90"
branch_labels = None
depends_on = None

def upgrade():
    if not op.get_context().as_sql:
        inspector = sa.inspect(op.get_bind())
        if not inspector.has_table("fallback_email_identity"):
            op.create_table("fallback_email_identity", sa.Column("owner_id", sa.Text, primary_key=True), sa.Column("address", sa.Text, nullable=False, unique=True))
        if not inspector.has_table("fallback_email_delivery"):
            op.create_table("fallback_email_delivery", sa.Column("owner_id", sa.Text, primary_key=True), sa.Column("request_id", sa.Text, primary_key=True), sa.Column("digest", sa.Text, nullable=False), sa.Column("payload", sa.Text, nullable=False), sa.Column("created_at", sa.BigInteger, nullable=False), sa.Column("provider_id", sa.Text), sa.Column("status", sa.Text, nullable=False))
        return
    op.create_table("fallback_email_identity", sa.Column("owner_id", sa.Text, primary_key=True), sa.Column("address", sa.Text, nullable=False, unique=True))
    op.create_table("fallback_email_delivery", sa.Column("owner_id", sa.Text, primary_key=True), sa.Column("request_id", sa.Text, primary_key=True), sa.Column("digest", sa.Text, nullable=False), sa.Column("payload", sa.Text, nullable=False), sa.Column("created_at", sa.BigInteger, nullable=False), sa.Column("provider_id", sa.Text), sa.Column("status", sa.Text, nullable=False))

def downgrade():
    op.drop_table("fallback_email_delivery")
    op.drop_table("fallback_email_identity")
