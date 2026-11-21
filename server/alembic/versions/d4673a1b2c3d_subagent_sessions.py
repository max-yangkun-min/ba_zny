"""Add named child sessions."""
import sqlalchemy as sa
from alembic import op

revision = "d4673a1b2c3d"
down_revision = "e81ab940c732"
branch_labels = None
depends_on = None


def upgrade():
    connection = op.get_bind()
    if connection.dialect.name == "sqlite":
        # The unversioned SQLite bootstrap materializes missing tables from
        # the current ORM before stamping the legacy revision.
        inspector = sa.inspect(connection)
        columns = {column["name"] for column in inspector.get_columns("sessions")}
        if {
            "parent_session_id", "subagent_name", "subagent_create_request_id",
            "subagent_isolation", "subagent_readonly",
        } <= columns:
            checks = {constraint["name"] for constraint in inspector.get_check_constraints("sessions")}
            indexes = {index["name"] for index in inspector.get_indexes("sessions") if index["unique"]}
            if {"ck_sessions_subagent_name", "ck_sessions_subagent_create_req"} <= checks and {
                "uq_sessions_parent_subagent_name", "uq_sessions_parent_create_req",
            } <= indexes:
                return
    name_check = "parent_session_id IS NULL OR (subagent_name IS NOT NULL AND length(trim(subagent_name)) > 0)"
    request_check = (
        "NOT subagent_readonly OR (parent_session_id IS NOT NULL AND "
        "subagent_create_request_id IS NOT NULL AND length(trim(subagent_create_request_id)) > 0)"
    )
    op.add_column("sessions", sa.Column("parent_session_id", sa.Text))
    op.execute(f"ALTER TABLE sessions ADD COLUMN subagent_name TEXT CONSTRAINT ck_sessions_subagent_name CHECK ({name_check})")
    op.add_column("sessions", sa.Column("subagent_create_request_id", sa.Text))
    op.add_column("sessions", sa.Column("subagent_isolation", sa.Text))
    op.execute(
        "ALTER TABLE sessions ADD COLUMN subagent_readonly BOOLEAN NOT NULL DEFAULT FALSE "
        f"CONSTRAINT ck_sessions_subagent_create_req CHECK ({request_check})"
    )
    for name, column, predicate in (
        ("uq_sessions_parent_subagent_name", "subagent_name", "parent_session_id IS NOT NULL"),
        (
            "uq_sessions_parent_create_req", "subagent_create_request_id",
            "parent_session_id IS NOT NULL AND subagent_create_request_id IS NOT NULL",
        ),
    ):
        op.create_index(
            name, "sessions", ["parent_session_id", column], unique=True,
            sqlite_where=sa.text(predicate), postgresql_where=sa.text(predicate),
        )


def downgrade():
    op.drop_index("uq_sessions_parent_create_req", table_name="sessions")
    op.drop_index("uq_sessions_parent_subagent_name", table_name="sessions")
    if op.get_bind().dialect.name == "postgresql":
        op.drop_constraint("ck_sessions_subagent_create_req", "sessions", type_="check")
        op.drop_constraint("ck_sessions_subagent_name", "sessions", type_="check")
    for column in (
        "subagent_readonly", "subagent_isolation", "subagent_create_request_id",
        "subagent_name", "parent_session_id",
    ):
        op.drop_column("sessions", column)
