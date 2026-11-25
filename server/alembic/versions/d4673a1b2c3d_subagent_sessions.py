"""Add named child sessions."""
import sqlalchemy as sa
from alembic import op

revision = "d4673a1b2c3d"
down_revision = "e81ab940c732"
branch_labels = None
depends_on = None


def upgrade():
    connection = op.get_bind()
    inspector = sa.inspect(connection)
    columns = {column["name"] for column in inspector.get_columns("sessions")}
    checks = {constraint["name"] for constraint in inspector.get_check_constraints("sessions")}
    indexes = {index["name"]: index for index in inspector.get_indexes("sessions")}
    name_check = "parent_session_id IS NULL OR (subagent_name IS NOT NULL AND length(trim(subagent_name)) > 0)"
    request_check = (
        "NOT subagent_readonly OR (parent_session_id IS NOT NULL AND "
        "subagent_create_request_id IS NOT NULL AND length(trim(subagent_create_request_id)) > 0)"
    )
    for column in (
        sa.Column("parent_session_id", sa.Text),
        sa.Column("subagent_create_request_id", sa.Text),
        sa.Column("subagent_isolation", sa.Text),
    ):
        if column.name not in columns:
            op.add_column("sessions", column)

    missing_checks = []
    for column, definition, name, check in (
        ("subagent_name", "TEXT", "ck_sessions_subagent_name", name_check),
        ("subagent_readonly", "BOOLEAN NOT NULL DEFAULT FALSE", "ck_sessions_subagent_create_req", request_check),
    ):
        if column not in columns:
            constraint = "" if name in checks else f" CONSTRAINT {name} CHECK ({check})"
            op.execute(f"ALTER TABLE sessions ADD COLUMN {column} {definition}{constraint}")
        elif name not in checks:
            missing_checks.append((name, check))
    if missing_checks:
        # SQLite can only add a CHECK to an existing column by copying the table.
        if connection.dialect.name == "sqlite" and connection.exec_driver_sql("PRAGMA foreign_keys").scalar():
            raise RuntimeError(f"{revision}: SQLite repair requires foreign_keys=OFF while rebuilding sessions")
        with op.batch_alter_table("sessions") as batch:
            for name, check in missing_checks:
                batch.create_check_constraint(name, check)
        if connection.dialect.name == "sqlite" and connection.exec_driver_sql(
            "PRAGMA foreign_key_check"
        ).first() is not None:
            raise RuntimeError(f"{revision}: sessions rebuild failed foreign_key_check")

    for name, column, predicate in (
        ("uq_sessions_parent_subagent_name", "subagent_name", "parent_session_id IS NOT NULL"),
        (
            "uq_sessions_parent_create_req", "subagent_create_request_id",
            "parent_session_id IS NOT NULL AND subagent_create_request_id IS NOT NULL",
        ),
    ):
        index = indexes.get(name)
        if index is not None:
            if not index["unique"] or index["column_names"] != ["parent_session_id", column] or index.get("dialect_options", {}).get(
                f"{connection.dialect.name}_where"
            ) is None:
                raise RuntimeError(f"{revision}: unexpected definition of {name}")
            continue
        op.create_index(
            name, "sessions", ["parent_session_id", column], unique=True,
            sqlite_where=sa.text(predicate), postgresql_where=sa.text(predicate),
        )


def downgrade():
    op.drop_index("uq_sessions_parent_create_req", table_name="sessions")
    op.drop_index("uq_sessions_parent_subagent_name", table_name="sessions")
    with op.batch_alter_table("sessions") as batch:
        batch.drop_constraint("ck_sessions_subagent_create_req", type_="check")
        batch.drop_constraint("ck_sessions_subagent_name", type_="check")
        for column in (
            "subagent_readonly", "subagent_isolation", "subagent_create_request_id",
            "subagent_name", "parent_session_id",
        ):
            batch.drop_column(column)
