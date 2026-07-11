from __future__ import annotations

import io
import zipfile
from pathlib import Path

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from blade_agent.server.app import create_app
from blade_agent.server.deps import get_engine, get_user_db
from blade_agent.server.routes._session_file_helpers import _resolve_sandbox_path
from auth_test_utils import get_current_auth_harness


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
    app = create_app(workspace=workspace, skills_path=skills)
    return TestClient(app)


def _ensure_user(user_id: str = "u1", username: str | None = None) -> None:
    user_db = get_user_db()
    if user_db.get_by_id(user_id) is None:
        username = username or f"user-{user_id}"
        user_db.ensure_casdoor_user(user_id, username)


def _create_session(user_id: str = "u1") -> tuple[str, Path]:
    _ensure_user(user_id)
    engine = get_engine()
    session_id = engine.create_session("file-boundary-test", user_id=user_id)
    user_workspace = engine.session_manager.sandbox_workspace_for_session(session_id)
    return session_id, user_workspace


def test_server_file_routes_allow_relative_paths_and_absolute_session_workspace_root(
    tmp_path: Path,
) -> None:
    client = _make_client(tmp_path)
    session_id, user_workspace = _create_session()
    guide_path = user_workspace / ".agents" / "skills" / "demo" / "SKILL.md"
    guide_path.parent.mkdir(parents=True)
    guide_path.write_text("# demo\n", encoding="utf-8")
    (user_workspace / "docs").mkdir()
    (user_workspace / "docs" / "note.txt").write_text("hello", encoding="utf-8")

    list_workspace = client.get(
        f"/api/sessions/{session_id}/ls/.",
        headers=_auth(),
    )
    assert list_workspace.status_code == 200
    assert [
        {key: entry[key] for key in ("name", "path", "is_dir", "tags")}
        for entry in list_workspace.json()
    ] == [{"name": "docs", "path": "docs", "is_dir": True, "tags": []}]

    workspace_root = f"/root/智能助手工作空间/{session_id}"
    encoded_workspace_root = f"%2Froot%2F智能助手工作空间%2F{session_id}"

    list_workspace_via_absolute_root = client.get(
        f"/api/sessions/{session_id}/ls/{encoded_workspace_root}",
        headers=_auth(),
    )
    assert list_workspace_via_absolute_root.status_code == 200
    assert list_workspace_via_absolute_root.json() == list_workspace.json()

    list_agent = client.get(
        f"/api/sessions/{session_id}/ls/.agents",
        headers=_auth(),
    )
    assert list_agent.status_code == 200
    agent_entries = {
        entry["name"]: {key: entry[key] for key in ("path", "is_dir", "tags")}
        for entry in list_agent.json()
    }
    assert agent_entries["skills"] == {
        "path": ".agents/skills",
        "is_dir": True,
        "tags": [],
    }

    read_skill = client.get(
        f"/api/sessions/{session_id}/files/.agents/skills/demo/SKILL.md",
        headers=_auth(),
    )
    assert read_skill.status_code == 200
    assert read_skill.text == "# demo\n"

    read_skill_via_absolute_root = client.get(
        f"/api/sessions/{session_id}/files/{encoded_workspace_root}/.agents/skills/demo/SKILL.md",
        headers=_auth(),
    )
    assert read_skill_via_absolute_root.status_code == 200
    assert read_skill_via_absolute_root.text == "# demo\n"
    assert workspace_root.endswith(session_id)

    upload_response = client.post(
        f"/api/sessions/{session_id}/upload/.agent/uploads",
        headers=_auth(),
        files=[("files", ("note.txt", b"uploaded", "text/plain"))],
    )
    assert upload_response.status_code == 200
    assert upload_response.json() == {"uploaded": ["note.txt"], "failed": []}
    assert (user_workspace / ".agent" / "uploads" / "note.txt").read_text(encoding="utf-8") == "uploaded"


def test_server_file_routes_apply_relative_paths_to_copy_rename_delete_and_download(
    tmp_path: Path,
) -> None:
    client = _make_client(tmp_path)
    session_id, user_workspace = _create_session()
    docs_dir = user_workspace / "docs"
    (docs_dir / "nested").mkdir(parents=True)
    source = docs_dir / "report.txt"
    source.write_text("report body", encoding="utf-8")
    (docs_dir / "nested" / "notes.txt").write_text("nested", encoding="utf-8")

    copy_response = client.post(
        f"/api/sessions/{session_id}/files/docs/report.txt/copy",
        headers=_auth(),
    )
    assert copy_response.status_code == 200
    assert copy_response.json() == {"path": "docs/report_copy.txt"}
    assert (docs_dir / "report_copy.txt").read_text(encoding="utf-8") == "report body"

    rename_response = client.post(
        f"/api/sessions/{session_id}/files/docs/report.txt/rename",
        headers=_auth(),
        json={"new_name": "report-final.txt"},
    )
    assert rename_response.status_code == 200
    assert rename_response.json() == {"path": "docs/report-final.txt"}
    assert not source.exists()
    assert (docs_dir / "report-final.txt").read_text(encoding="utf-8") == "report body"

    download_response = client.get(
        f"/api/sessions/{session_id}/download-dir/docs",
        headers=_auth(),
    )
    assert download_response.status_code == 200
    assert download_response.headers["content-type"] == "application/zip"
    archive = zipfile.ZipFile(io.BytesIO(download_response.content))
    assert sorted(archive.namelist()) == ["nested/notes.txt", "report-final.txt", "report_copy.txt"]

    delete_response = client.delete(
        f"/api/sessions/{session_id}/files/docs/report-final.txt",
        headers=_auth(),
    )
    assert delete_response.status_code == 200
    assert delete_response.json() == {"deleted": True}
    assert not (docs_dir / "report-final.txt").exists()


def test_server_file_routes_allow_download_dir_on_absolute_session_workspace_root(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    session_id, user_workspace = _create_session()
    (user_workspace / "root.txt").write_text("root file", encoding="utf-8")
    nested_dir = user_workspace / "docs"
    nested_dir.mkdir()
    (nested_dir / "note.txt").write_text("nested", encoding="utf-8")

    response = client.get(
        f"/api/sessions/{session_id}/download-dir/%2Froot%2F智能助手工作空间%2F{session_id}",
        headers=_auth(),
    )

    assert response.status_code == 200
    archive = zipfile.ZipFile(io.BytesIO(response.content))
    assert "docs/note.txt" in archive.namelist()
    assert "root.txt" in archive.namelist()


def test_server_file_routes_reject_copy_rename_delete_on_absolute_session_workspace_root(
    tmp_path: Path,
) -> None:
    client = _make_client(tmp_path)
    session_id, user_workspace = _create_session()
    (user_workspace / "keep.txt").write_text("keep", encoding="utf-8")

    copy_response = client.post(
        f"/api/sessions/{session_id}/files/%2Froot%2F智能助手工作空间%2F{session_id}/copy",
        headers=_auth(),
    )
    assert copy_response.status_code == 400
    assert copy_response.json() == {"detail": "cannot operate on sandbox root"}

    rename_response = client.post(
        f"/api/sessions/{session_id}/files/%2Froot%2F智能助手工作空间%2F{session_id}/rename",
        headers=_auth(),
        json={"new_name": "renamed-workspace"},
    )
    assert rename_response.status_code == 400
    assert rename_response.json() == {"detail": "cannot operate on sandbox root"}

    delete_response = client.delete(
        f"/api/sessions/{session_id}/files/%2Froot%2F智能助手工作空间%2F{session_id}",
        headers=_auth(),
    )
    assert delete_response.status_code == 400
    assert delete_response.json() == {"detail": "cannot operate on sandbox root"}

    assert user_workspace.exists()
    assert (user_workspace / "keep.txt").read_text(encoding="utf-8") == "keep"
    assert not (user_workspace.parent / "workspace_copy").exists()
    assert not (user_workspace.parent / "renamed-workspace").exists()


def test_server_file_routes_allow_real_workspace_subdirectory_access(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    session_id, user_workspace = _create_session()
    nested_workspace_file = user_workspace / "workspace" / "foo.txt"
    nested_workspace_file.parent.mkdir()
    nested_workspace_file.write_text("inside nested workspace dir", encoding="utf-8")

    response = client.get(
        f"/api/sessions/{session_id}/files/workspace/foo.txt",
        headers=_auth(),
    )

    assert response.status_code == 200
    assert response.text == "inside nested workspace dir"


def test_server_file_routes_reject_blade_alias_for_all_file_operations(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    session_id, user_workspace = _create_session()
    engine = get_engine()
    blade_meta_dir = engine.session_manager.blade_meta_dir(session_id)
    history_file = blade_meta_dir / "history" / "turn-1.jsonl"
    history_file.write_text("secret", encoding="utf-8")
    (user_workspace / "note.txt").write_text("visible", encoding="utf-8")

    cases = [
        ("GET", f"/api/sessions/{session_id}/ls/.blade", None),
        ("GET", f"/api/sessions/{session_id}/files/.blade/history/turn-1.jsonl", None),
        (
            "POST",
            f"/api/sessions/{session_id}/upload/.blade/history",
            {"files": [("files", ("note.txt", b"nope", "text/plain"))]},
        ),
        (
            "POST",
            f"/api/sessions/{session_id}/files/.blade/history/turn-1.jsonl/rename",
            {"json": {"new_name": "renamed.jsonl"}},
        ),
        ("POST", f"/api/sessions/{session_id}/files/.blade/history/turn-1.jsonl/copy", None),
        ("DELETE", f"/api/sessions/{session_id}/files/.blade/history/turn-1.jsonl", None),
        ("GET", f"/api/sessions/{session_id}/download-dir/.blade/history", None),
        (
            "PUT",
            f"/api/sessions/{session_id}/files/.blade/history/new.jsonl",
            {"json": {"content": "nope"}},
        ),
    ]

    for method, url, extra in cases:
        kwargs = {"headers": _auth()}
        if extra:
            kwargs.update(extra)
        response = client.request(method, url, **kwargs)
        assert response.status_code == 403, (method, url, response.text)
        assert response.json() == {"detail": "Access denied"}

    assert history_file.read_text(encoding="utf-8") == "secret"
    assert (user_workspace / "note.txt").read_text(encoding="utf-8") == "visible"


def test_resolve_sandbox_path_rejects_legacy_workspace_blade_aliases(tmp_path: Path) -> None:
    _make_client(tmp_path)
    session_id, _ = _create_session()
    sandbox = get_engine().session_manager.user_workspace(session_id).resolve()

    for path in (
        "/workspace/.blade/history/foo.jsonl",
        "//workspace/.blade/history/foo.jsonl",
    ):
        with pytest.raises(HTTPException, match="Access denied") as exc_info:
            _resolve_sandbox_path(sandbox, path)
        assert exc_info.value.status_code == 403


def test_server_file_routes_reject_legacy_workspace_blade_aliases_for_all_file_operations(
    tmp_path: Path,
) -> None:
    client = _make_client(tmp_path)
    session_id, user_workspace = _create_session()
    (user_workspace / "note.txt").write_text("visible", encoding="utf-8")

    for prefix in ("%2Fworkspace", "/workspace"):
        cases = [
            ("GET", f"/api/sessions/{session_id}/ls/{prefix}/.blade/history", None),
            (
                "POST",
                f"/api/sessions/{session_id}/upload/{prefix}/.blade/history",
                {"files": [("files", ("note.txt", b"nope", "text/plain"))]},
            ),
            (
                "POST",
                f"/api/sessions/{session_id}/files/{prefix}/.blade/history/foo.jsonl/rename",
                {"json": {"new_name": "renamed.jsonl"}},
            ),
            (
                "POST",
                f"/api/sessions/{session_id}/files/{prefix}/.blade/history/foo.jsonl/copy",
                None,
            ),
            (
                "DELETE",
                f"/api/sessions/{session_id}/files/{prefix}/.blade/history/foo.jsonl",
                None,
            ),
            (
                "GET",
                f"/api/sessions/{session_id}/download-dir/{prefix}/.blade/history",
                None,
            ),
        ]

        for method, url, extra in cases:
            kwargs = {"headers": _auth()}
            if extra:
                kwargs.update(extra)
            response = client.request(method, url, **kwargs)
            assert response.status_code == 403, (prefix, method, url, response.text)
            assert response.json() == {"detail": "Access denied"}

    assert not (user_workspace / ".blade").exists()
    assert (user_workspace / "note.txt").read_text(encoding="utf-8") == "visible"
