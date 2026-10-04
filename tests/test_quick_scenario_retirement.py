"""Retirement keeps archival data while removing application ownership."""
from pathlib import Path

import sqlalchemy as sa
from fastapi.testclient import TestClient

from blade_agent.host.db_models import QuickScenario
from blade_agent.server.app import create_app


def test_startup_preserves_archival_rows_and_has_no_scenario_routes(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    db = sa.create_engine(f"sqlite:///{workspace / '.sessions.db'}")
    QuickScenario.__table__.create(db)
    with db.begin() as connection:
        connection.execute(QuickScenario.__table__.insert().values(
            user_id="archived-user", name="old card", prompt_template="{user_input}",
            init_script="touch must-not-run", created_at="old", updated_at="old",
        ))
    app = create_app(workspace=workspace)
    paths = TestClient(app).get("/openapi.json").json()["paths"]
    assert not any(path.startswith("/api/scenarios") for path in paths)
    with db.connect() as connection:
        row = connection.execute(sa.select(QuickScenario.__table__)).mappings().one()
        assert row["init_script"] == "touch must-not-run"
        assert row["name"] == "old card"
    db.dispose()


def test_preview_ignores_malformed_retired_config(tmp_path: Path) -> None:
    import io
    import zipfile
    from fastapi import UploadFile
    from blade_agent.server.routes._session_import_export import preview_session_import

    for path in ("session/.agent/scenario/config.json", "session/workspace/.agent/scenario/config.json"):
        content = io.BytesIO()
        with zipfile.ZipFile(content, "w") as archive:
            archive.writestr("session/session_metadata.json", '{"intent":"old archive"}')
            archive.writestr(path, "not valid JSON")
        content.seek(0)
        result = preview_session_import(UploadFile(filename="legacy.zip", file=content))
        assert result["scenario"] is None
