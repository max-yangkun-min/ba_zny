from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations


@pytest.mark.parametrize("column_exists", [False, True], ids=["old-table", "current-metadata"])
def test_questionnaire_migration_keeps_existing_profile(tmp_path, column_exists):
    path = Path(__file__).resolve().parents[1] / "server/alembic/versions/c821a43f019d_profile_questionnaire_snapshot.py"
    spec = importlib.util.spec_from_file_location("questionnaire_migration", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    engine = sa.create_engine(f"sqlite:///{tmp_path / 'profile.db'}")
    with engine.begin() as conn:
        extra = ", questionnaire_response TEXT" if column_exists else ""
        conn.exec_driver_sql(f"CREATE TABLE user_profiles (user_id TEXT PRIMARY KEY, work_identity TEXT{extra})")
        conn.exec_driver_sql("INSERT INTO user_profiles(user_id, work_identity) VALUES ('user-a', '法务')")
        with Operations.context(MigrationContext.configure(conn)):
            module.upgrade()
            conn.exec_driver_sql("UPDATE user_profiles SET questionnaire_response='saved-meaning'")
            module.upgrade()
        assert conn.exec_driver_sql("SELECT work_identity, questionnaire_response FROM user_profiles").one() == ("法务", "saved-meaning")
    engine.dispose()


def test_questionnaire_migration_emits_sql_without_database():
    import io
    path = Path(__file__).resolve().parents[1] / "server/alembic/versions/c821a43f019d_profile_questionnaire_snapshot.py"
    spec = importlib.util.spec_from_file_location("questionnaire_migration_sql", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    output = io.StringIO()
    context = MigrationContext.configure(dialect_name="postgresql", opts={"as_sql": True, "output_buffer": output})
    with Operations.context(context):
        module.upgrade()
    assert "ALTER TABLE user_profiles ADD COLUMN questionnaire_response TEXT" in output.getvalue()
