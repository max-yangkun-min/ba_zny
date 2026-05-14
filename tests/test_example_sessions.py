from __future__ import annotations

import os
import zipfile
from pathlib import Path

from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.host.example_sessions import (
    EXAMPLES_IMPORTED_AT_KEY,
    parse_example_paths,
)
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_engine, get_user_db


def _auth(user_id: str = "u1") -> dict[str, str]:
    _ensure_user(user_id)
    token = get_current_auth_harness().issue_token(
        sub=user_id,
        preferred_username=f"user-{user_id}",
    )
    return {"Authorization": f"Bearer {token}"}


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    skill_env_keys = ("BLADE_SKILL_PATHS", "SKILLS_PATH", "BLADE_SKILL_DOWNLOAD_CACHE")
    old_env = {key: os.environ.get(key) for key in skill_env_keys}
    for key in skill_env_keys:
        os.environ.pop(key, None)
    try:
        app = create_app(workspace=workspace, skills_path=skills)
    finally:
        for key, value in old_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
    return TestClient(app)


def _ensure_user(user_id: str = "u1") -> None:
    user_db = get_user_db()
    if user_db.get_by_id(user_id) is None:
        user_db.ensure_casdoor_user(user_id, f"user-{user_id}")


def _write_example_zip(path: Path, *, label: str) -> None:
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(f"{label}/workspace/example.txt", label)
        zf.writestr(f"{label}/session_metadata.json", "{}")


def test_parse_paths_handles_pathsep_and_missing_var(tmp_path: Path) -> None:
    first = tmp_path / "first.zip"
    second = tmp_path / "second.zip"

    assert parse_example_paths(None) == []
    assert parse_example_paths("") == []
    assert parse_example_paths(f"{first}{os.pathsep}{second}") == [first, second]


def test_first_call_imports_and_pins(tmp_path: Path, monkeypatch) -> None:
    example_zip = tmp_path / "example.zip"
    _write_example_zip(example_zip, label="example")
    monkeypatch.setenv("BLADE_EXAMPLE_SESSION_PATHS", str(example_zip))

    client = _make_client(tmp_path)
    response = client.get("/api/sessions", headers=_auth())

    assert response.status_code == 200
    body = response.json()
    assert body["total"] == 1
    assert body["items"][0]["is_pinned"] is True
    assert get_user_db().get_preference("u1", EXAMPLES_IMPORTED_AT_KEY)


def test_second_call_short_circuits(tmp_path: Path, monkeypatch) -> None:
    first_zip = tmp_path / "first.zip"
    second_zip = tmp_path / "second.zip"
    _write_example_zip(first_zip, label="first")
    _write_example_zip(second_zip, label="second")
    monkeypatch.setenv("BLADE_EXAMPLE_SESSION_PATHS", str(first_zip))

    client = _make_client(tmp_path)
    first_response = client.get("/api/sessions", headers=_auth())
    assert first_response.status_code == 200

    monkeypatch.setenv("BLADE_EXAMPLE_SESSION_PATHS", str(second_zip))
    second_response = client.get("/api/sessions", headers=_auth())

    assert second_response.status_code == 200
    assert second_response.json()["total"] == 1


def test_missing_zip_logged_and_skipped(tmp_path: Path, monkeypatch, caplog) -> None:
    missing_zip = tmp_path / "missing.zip"
    valid_zip = tmp_path / "valid.zip"
    _write_example_zip(valid_zip, label="valid")
    monkeypatch.setenv(
        "BLADE_EXAMPLE_SESSION_PATHS",
        f"{missing_zip}{os.pathsep}{valid_zip}",
    )

    client = _make_client(tmp_path)
    response = client.get("/api/sessions", headers=_auth())

    assert response.status_code == 200
    assert response.json()["total"] == 1
    assert "example session zip not found" in caplog.text


def test_partial_failure_still_writes_marker(tmp_path: Path, monkeypatch, caplog) -> None:
    bad_zip = tmp_path / "bad.zip"
    valid_zip = tmp_path / "valid.zip"
    bad_zip.write_text("not a zip", encoding="utf-8")
    _write_example_zip(valid_zip, label="valid")
    monkeypatch.setenv(
        "BLADE_EXAMPLE_SESSION_PATHS",
        f"{bad_zip}{os.pathsep}{valid_zip}",
    )

    client = _make_client(tmp_path)
    response = client.get("/api/sessions", headers=_auth())

    assert response.status_code == 200
    assert response.json()["total"] == 1
    assert get_user_db().get_preference("u1", EXAMPLES_IMPORTED_AT_KEY)
    assert "failed to import example session" in caplog.text


def test_http_import_route_behavior_unchanged(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.delenv("BLADE_EXAMPLE_SESSION_PATHS", raising=False)
    example_zip = tmp_path / "manual.zip"
    _write_example_zip(example_zip, label="manual")

    client = _make_client(tmp_path)
    with example_zip.open("rb") as file_obj:
        response = client.post(
            "/api/sessions/import",
            files={"file": ("manual.zip", file_obj, "application/zip")},
            data={"name": "手动导入"},
            headers=_auth(),
        )

    assert response.status_code == 200
    session_id = response.json()["session_id"]
    assert get_engine().get_session(session_id).intent == "手动导入"
