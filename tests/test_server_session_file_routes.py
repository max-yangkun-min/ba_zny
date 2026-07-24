from __future__ import annotations

import io
import json
import os
import zipfile
from pathlib import Path, PurePosixPath
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from blade_agent.server.app import create_app
from blade_agent.server.deps import get_engine, get_user_db
from blade_agent.server.routes import _session_file_helpers
from blade_agent.server.routes import _session_daemon_files
from blade_agent.server.routes import sessions as session_routes
from blade_agent.server.routes import sessions_files as session_file_routes
from blade_agent.server.routes._session_file_helpers import _deduplicate_filename, _normalize_upload_relative_path
from blade_agent.host.file_tags import read_file_tags
from auth_test_utils import get_current_auth_harness
from blade_agent.server.routes._agent_board_runtime_binding import ProjectRuntime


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
        user_db.ensure_casdoor_user(user_id, username or f"user-{user_id}")


def _create_session(user_id: str = "u1") -> tuple[str, Path]:
    _ensure_user(user_id)
    engine = get_engine()
    session_id = engine.create_session("file-route-test", user_id=user_id)
    sandbox = engine.get_session_sandbox(session_id)
    return session_id, sandbox


class _FakeDaemonSessionFiles:
    path_type = PurePosixPath

    def __init__(self) -> None:
        self.root = "/Users/alice/project"
        self.files: dict[str, bytes] = {
            f"{self.root}/notes.txt": b"from daemon",
        }
        self.calls: list[tuple[str, dict[str, object]]] = []

    def resolve(self, raw_path: str) -> tuple[str, str]:
        requested = PurePosixPath(raw_path)
        path = requested if requested.is_absolute() else PurePosixPath(self.root) / requested
        path.relative_to(PurePosixPath(self.root))
        return str(path), path.name

    def display(self, native_path: str) -> str:
        relative = PurePosixPath(native_path).relative_to(PurePosixPath(self.root))
        return "." if not relative.parts else relative.as_posix()

    async def info(self, raw_path: str) -> dict[str, object]:
        path, _name = self.resolve(raw_path)
        return {"exists": path in self.files, "is_dir": False}

    async def read(self, raw_path: str) -> tuple[str, bytes]:
        path, name = self.resolve(raw_path)
        return name, self.files[path]

    async def write(self, raw_path: str, content: bytes) -> str:
        path, _name = self.resolve(raw_path)
        self.files[path] = content
        return path

    async def request(
        self,
        method: str,
        params: dict[str, object],
        *,
        timeout: float = 120,
    ):
        del timeout
        self.calls.append((method, params))
        if method == "list_dir":
            return [
                {
                    "name": "notes.txt",
                    "is_dir": False,
                    "created_at": 123.0,
                }
            ]
        if method == "rename_path":
            source = str(params["source"])
            target = str(params["target"])
            self.files[target] = self.files.pop(source)
        elif method == "copy_path":
            self.files[str(params["target"])] = self.files[str(params["source"])]
        elif method == "remove_path":
            self.files.pop(str(params["path"]), None)
        return {"ok": True}


def test_daemon_session_file_routes_never_use_server_shadow_path(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _make_client(tmp_path)
    daemon_files = _FakeDaemonSessionFiles()
    monkeypatch.setattr(
        session_file_routes,
        "daemon_session_files",
        lambda _session_id, _user_id: daemon_files,
    )

    listed = client.get("/api/sessions/desktop-session/ls/.", headers=_auth())
    assert listed.status_code == 200
    assert listed.json() == [
        {
            "name": "notes.txt",
            "path": "notes.txt",
            "is_dir": False,
            "created_at": 123.0,
            "tags": [],
        }
    ]

    read = client.get(
        "/api/sessions/desktop-session/files/notes.txt",
        headers=_auth(),
    )
    assert read.status_code == 200
    assert read.text == "from daemon"

    written = client.put(
        "/api/sessions/desktop-session/files/docs/new.txt",
        headers=_auth(),
        json={"content": "saved remotely"},
    )
    assert written.status_code == 200
    assert daemon_files.files[
        "/Users/alice/project/docs/new.txt"
    ] == b"saved remotely"

    uploaded = client.post(
        "/api/sessions/desktop-session/upload/.",
        headers=_auth(),
        files=[("files", ("upload.txt", b"uploaded remotely", "text/plain"))],
    )
    assert uploaded.status_code == 200
    assert uploaded.json() == {"uploaded": ["upload.txt"], "failed": []}
    assert daemon_files.files[
        "/Users/alice/project/upload.txt"
    ] == b"uploaded remotely"
    assert not (tmp_path / "workspace" / "desktop-session").exists()


def test_daemon_upload_enforces_rpc_sized_limit(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _make_client(tmp_path)
    daemon_files = _FakeDaemonSessionFiles()
    monkeypatch.setattr(
        session_file_routes,
        "daemon_session_files",
        lambda _session_id, _user_id: daemon_files,
    )
    monkeypatch.setattr(_session_daemon_files, "MAX_DAEMON_RPC_FILE_SIZE", 4)

    response = client.post(
        "/api/sessions/desktop-session/upload/.",
        headers=_auth(),
        files=[("files", ("large.bin", b"12345", "application/octet-stream"))],
    )

    assert response.status_code == 413
    assert response.json() == {"uploaded": [], "failed": ["large.bin"]}
    assert f"{daemon_files.root}/large.bin" not in daemon_files.files


def test_daemon_session_files_uses_authoritative_workspace_resolver(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    binding = SimpleNamespace(
        runtime_type="daemon",
        daemon_id="desktop-a",
        blade_home="/Users/alice/智能助手工作空间/session-a",
    )
    engine = SimpleNamespace(
        session_manager=SimpleNamespace(
            workspace_display_path=lambda _session_id: "/Users/alice/projects/portal"
        )
    )
    runtime = SimpleNamespace(daemon_os="darwin")
    monkeypatch.setattr(
        _session_daemon_files,
        "get_session_runtime_index",
        lambda: SimpleNamespace(get=lambda _session_id: binding),
    )
    monkeypatch.setattr(_session_daemon_files, "get_engine", lambda: engine)
    monkeypatch.setattr(
        _session_daemon_files,
        "_get_readable_session",
        lambda *_args: SimpleNamespace(user_id="owner-a"),
    )
    monkeypatch.setattr(
        _session_daemon_files,
        "session_runtime",
        lambda *_args: runtime,
    )

    selected = _session_daemon_files.daemon_session_files(
        "session-a",
        "viewer-a",
    )

    assert selected is not None
    assert selected.root == "/Users/alice/projects/portal"
    assert selected.runtime is runtime


def test_windows_daemon_session_files_reject_platform_state_case_insensitively() -> None:
    daemon_files = _session_daemon_files.DaemonSessionFiles(
        runtime=ProjectRuntime(
            runtime_type="daemon",
            home_path=r"C:\Users\alice",
            daemon_id="desktop-a",
            daemon_os="windows",
        ),
        root=r"C:\Users\alice",
    )

    with pytest.raises(HTTPException, match="Access denied"):
        daemon_files.resolve(r".BLADE\runtime\session-a")
    with pytest.raises(HTTPException, match="Access denied"):
        daemon_files.resolve(r"C:\Users\alice\.BlAdE\runtime\session-a")


def test_daemon_session_rename_copy_and_delete_use_daemon(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _make_client(tmp_path)
    daemon_files = _FakeDaemonSessionFiles()
    monkeypatch.setattr(
        session_file_routes,
        "daemon_session_files",
        lambda _session_id, _user_id: daemon_files,
    )

    renamed = client.post(
        "/api/sessions/desktop-session/files/notes.txt/rename",
        headers=_auth(),
        json={"new_name": "renamed.txt"},
    )
    copied = client.post(
        "/api/sessions/desktop-session/files/renamed.txt/copy",
        headers=_auth(),
    )
    deleted = client.delete(
        "/api/sessions/desktop-session/files/renamed_copy.txt",
        headers=_auth(),
    )

    assert renamed.json() == {"path": "renamed.txt"}
    assert copied.json() == {"path": "renamed_copy.txt"}
    assert deleted.json() == {"deleted": True}
    assert [method for method, _params in daemon_files.calls] == [
        "rename_path",
        "copy_path",
        "remove_path",
    ]


def test_deduplicate_filename_supports_numeric_suffixes_and_multi_suffix(tmp_path: Path) -> None:
    (tmp_path / "README.md").write_text("base", encoding="utf-8")
    (tmp_path / "README_1.md").write_text("dup", encoding="utf-8")
    (tmp_path / "document.tar.gz").write_text("archive", encoding="utf-8")

    assert _deduplicate_filename(tmp_path, "README.md").name == "README_2.md"
    assert _deduplicate_filename(tmp_path, "README_1.md").name == "README_2.md"
    assert _deduplicate_filename(tmp_path, "document.tar.gz").name == "document_1.tar.gz"


def test_deduplicate_filename_has_attempt_limit(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(_session_file_helpers, "MAX_PATH_SUFFIX_ATTEMPTS", 1)
    (tmp_path / "report.txt").write_text("base", encoding="utf-8")
    (tmp_path / "report_1.txt").write_text("conflict", encoding="utf-8")

    with pytest.raises(session_routes.HTTPException) as exc_info:
        _deduplicate_filename(tmp_path, "report.txt")

    assert exc_info.value.status_code == 409
    assert exc_info.value.detail == "Too many conflicting files"


def test_normalize_upload_relative_path_rejects_traversal_and_absolute_paths() -> None:
    assert _normalize_upload_relative_path("folder\\nested\\file.txt") == (
        "folder/nested/file.txt",
        Path("folder") / "nested" / "file.txt",
    )
    assert _normalize_upload_relative_path("../escape.txt") is None
    assert _normalize_upload_relative_path("folder/../escape.txt") is None
    assert _normalize_upload_relative_path("/absolute/file.txt") is None
    assert _normalize_upload_relative_path("C:/absolute/file.txt") is None


def test_upload_deduplicates_existing_filename_and_returns_actual_name(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    session_id, sandbox = _create_session()
    (sandbox / "note.txt").write_text("original", encoding="utf-8")

    response = client.post(
        f"/api/sessions/{session_id}/upload/.",
        headers=_auth(),
        files=[("files", ("note.txt", b"new content", "text/plain"))],
    )

    assert response.status_code == 200
    assert response.json() == {"uploaded": ["note_1.txt"], "failed": []}
    assert (sandbox / "note.txt").read_text(encoding="utf-8") == "original"
    assert (sandbox / "note_1.txt").read_text(encoding="utf-8") == "new content"
    assert read_file_tags(sandbox / "note_1.txt") == ["用户上传"]

    ls_response = client.get(
        f"/api/sessions/{session_id}/ls/.",
        headers=_auth(),
    )
    assert ls_response.status_code == 200
    uploaded_entry = next(entry for entry in ls_response.json() if entry["name"] == "note_1.txt")
    assert uploaded_entry["tags"] == ["用户上传"]


def test_upload_folder_paths_preserve_relative_paths_and_reject_traversal(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    session_id, sandbox = _create_session()

    response = client.post(
        f"/api/sessions/{session_id}/upload/docs",
        headers=_auth(),
        data={"paths": json.dumps(["team/report.txt", "../escape.txt"])},
        files=[
            ("files", ("report.txt", b"quarterly report", "text/plain")),
            ("files", ("escape.txt", b"nope", "text/plain")),
        ],
    )

    assert response.status_code == 200
    assert response.json() == {"uploaded": ["team/report.txt"], "failed": ["../escape.txt"]}
    assert (sandbox / "docs" / "team" / "report.txt").read_text(encoding="utf-8") == "quarterly report"
    assert not (sandbox / "escape.txt").exists()


def test_upload_allows_user_home_root(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    session_id, _sandbox = _create_session()
    user_home = tmp_path / "user-home"
    user_home.mkdir()
    get_engine().session_manager.register_user_home("u1", user_home)

    response = client.post(
        f"/api/sessions/{session_id}/upload/%2Froot",
        headers=_auth(),
        files=[("files", ("home-note.txt", b"hello", "text/plain"))],
    )

    assert response.status_code == 200
    assert response.json() == {"uploaded": ["home-note.txt"], "failed": []}
    assert (user_home / "home-note.txt").read_text(encoding="utf-8") == "hello"


def test_root_uses_session_home_fallback_without_registered_user_home(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    session_id, sandbox = _create_session()

    upload_response = client.post(
        f"/api/sessions/{session_id}/upload/%2Froot",
        headers=_auth(),
        files=[("files", ("fallback-note.txt", b"hello", "text/plain"))],
    )

    assert upload_response.status_code == 200
    assert upload_response.json() == {"uploaded": ["fallback-note.txt"], "failed": []}
    assert (sandbox / ".root" / "fallback-note.txt").read_text(encoding="utf-8") == "hello"

    ls_response = client.get(
        f"/api/sessions/{session_id}/ls/%2Froot",
        headers=_auth(),
    )
    assert ls_response.status_code == 200
    assert ls_response.json()[0]["path"] == "/root/fallback-note.txt"


def test_file_routes_resolve_blade_os_user_home_before_sandbox_path(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _make_client(tmp_path)
    _ensure_user("u1")
    engine = get_engine()
    user_home = tmp_path / "blade-os-files" / "users" / "1"
    docs = user_home / "文档"
    docs.mkdir(parents=True)
    (docs / "shoulder-explainer.html").write_text("html", encoding="utf-8")

    def fake_resolve_user_home(session):
        assert session.user_id == "u1"
        return user_home

    monkeypatch.setattr(
        engine,
        "_resolve_user_home_host_path",
        fake_resolve_user_home,
    )
    session_id = engine.create_session("persistent-file-route-test", user_id="u1")

    response = client.get(
        f"/api/sessions/{session_id}/ls/%2Froot%2F文档",
        headers=_auth(),
    )

    assert response.status_code == 200
    assert response.json()[0]["path"] == "/root/文档/shoulder-explainer.html"
    assert engine.session_manager.sandbox_workspace_for_session(session_id) == (
        user_home / "智能助手工作空间" / session_id
    )
    assert (user_home / ".blade" / "runtime" / session_id / "skills").is_dir()


def test_ls_allows_shared_viewer_access(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    session_id, sandbox = _create_session(user_id="owner-a")
    (sandbox / "shared.txt").write_text("shared", encoding="utf-8")
    get_engine().update_session_shared(session_id, True)

    response = client.get(
        f"/api/sessions/{session_id}/ls/.",
        headers=_auth("owner-b"),
    )

    assert response.status_code == 200
    [entry] = response.json()
    assert entry["name"] == "shared.txt"
    assert entry["path"] == "shared.txt"
    assert entry["is_dir"] is False


def test_shared_viewer_cannot_browse_owner_home(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    session_id, _sandbox = _create_session(user_id="owner-a")
    manager = get_engine().session_manager
    owner_home = manager.local_user_home("owner-a")
    manager.register_user_home("owner-a", owner_home)
    (owner_home / "文档").mkdir(parents=True)
    (owner_home / "文档" / "private.txt").write_text("secret", encoding="utf-8")
    get_engine().update_session_shared(session_id, True)

    response = client.get(
        f"/api/sessions/{session_id}/ls/%2Froot%2F文档",
        headers=_auth("owner-b"),
    )

    assert response.status_code == 200
    assert response.json() == []


def test_ls_root_lists_user_home_with_root_paths(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    session_id, _sandbox = _create_session()
    user_home = tmp_path / "user-home"
    workspace_root = user_home / "智能助手工作空间"
    current_session = workspace_root / session_id
    other_session = workspace_root / "other-session"
    other_session.mkdir(parents=True)
    (other_session / "report.docx").write_bytes(b"docx")
    current_session.mkdir(parents=True)
    (current_session / "note.txt").write_text("note", encoding="utf-8")
    get_engine().session_manager.register_user_home("u1", user_home)

    response = client.get(
        f"/api/sessions/{session_id}/ls/%2Froot",
        headers=_auth(),
    )

    assert response.status_code == 200
    assert response.json() == [
        {
            "name": "智能助手工作空间",
            "path": "/root/智能助手工作空间",
            "is_dir": True,
            "created_at": response.json()[0]["created_at"],
            "tags": [],
        }
    ]

    nested = client.get(
        f"/api/sessions/{session_id}/ls/%2Froot%2F智能助手工作空间",
        headers=_auth(),
    )

    assert nested.status_code == 200
    entries = {entry["name"]: entry for entry in nested.json()}
    assert entries[session_id]["path"] == f"/root/智能助手工作空间/{session_id}"
    assert entries["other-session"]["path"] == "/root/智能助手工作空间/other-session"


def test_absolute_session_workspace_path_round_trips_for_file_routes(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    session_id, sandbox = _create_session()
    (sandbox / "report.txt").write_text("report", encoding="utf-8")

    response = client.get(
        f"/api/sessions/{session_id}/ls/%2Froot%2F智能助手工作空间%2F{session_id}",
        headers=_auth(),
    )

    assert response.status_code == 200
    assert response.json()[0]["path"] == "report.txt"


def test_home_file_paths_keep_root_prefix_when_listing_nested_dirs(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    session_id, _sandbox = _create_session()
    user_home = tmp_path / "user-home"
    docs = user_home / "Documents"
    docs.mkdir(parents=True)
    (docs / "home-note.txt").write_text("hello", encoding="utf-8")
    get_engine().session_manager.register_user_home("u1", user_home)

    response = client.get(
        f"/api/sessions/{session_id}/ls/%2Froot%2FDocuments",
        headers=_auth(),
    )

    assert response.status_code == 200
    assert response.json()[0]["path"] == "/root/Documents/home-note.txt"



def test_ls_rejects_private_viewer_access(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    session_id, sandbox = _create_session(user_id="owner-a")
    (sandbox / "private.txt").write_text("private", encoding="utf-8")

    response = client.get(
        f"/api/sessions/{session_id}/ls/.",
        headers=_auth("owner-b"),
    )

    assert response.status_code == 403
    assert response.json()["detail"] == "Access denied"


def test_copy_rename_and_delete_file_routes(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    session_id, sandbox = _create_session()
    source = sandbox / "report.txt"
    source.write_text("report body", encoding="utf-8")
    empty_dir = sandbox / "empty-dir"
    empty_dir.mkdir()

    copy_response = client.post(
        f"/api/sessions/{session_id}/files/report.txt/copy",
        headers=_auth(),
    )
    assert copy_response.status_code == 200
    assert copy_response.json() == {"path": "report_copy.txt"}
    assert (sandbox / "report_copy.txt").read_text(encoding="utf-8") == "report body"

    rename_response = client.post(
        f"/api/sessions/{session_id}/files/report.txt/rename",
        headers=_auth(),
        json={"new_name": "report-final.txt"},
    )
    assert rename_response.status_code == 200
    assert rename_response.json() == {"path": "report-final.txt"}
    assert not source.exists()
    assert (sandbox / "report-final.txt").read_text(encoding="utf-8") == "report body"

    delete_file_response = client.delete(
        f"/api/sessions/{session_id}/files/report_copy.txt",
        headers=_auth(),
    )
    assert delete_file_response.status_code == 200
    assert not (sandbox / "report_copy.txt").exists()

    delete_dir_response = client.delete(
        f"/api/sessions/{session_id}/files/empty-dir",
        headers=_auth(),
    )
    assert delete_dir_response.status_code == 200
    assert not empty_dir.exists()


def test_delete_non_empty_directory_succeeds(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    session_id, sandbox = _create_session()
    target_dir = sandbox / "docs"
    target_dir.mkdir()
    (target_dir / "readme.md").write_text("hi", encoding="utf-8")

    response = client.delete(
        f"/api/sessions/{session_id}/files/docs",
        headers=_auth(),
    )

    assert response.status_code == 200
    assert response.json()["deleted"] is True
    assert not target_dir.exists()


def test_delete_symlink_only_removes_link_not_target(tmp_path: Path) -> None:
    if not hasattr(os, "symlink"):
        pytest.skip("symlink not supported on this platform")

    client = _make_client(tmp_path)
    session_id, sandbox = _create_session()
    outside_dir = tmp_path / "outside"
    outside_dir.mkdir()
    (outside_dir / "keep.txt").write_text("keep", encoding="utf-8")
    os.symlink(outside_dir, sandbox / "linked-dir", target_is_directory=True)

    response = client.delete(
        f"/api/sessions/{session_id}/files/linked-dir",
        headers=_auth(),
    )

    assert response.status_code == 200
    assert not (sandbox / "linked-dir").exists()
    assert (outside_dir / "keep.txt").read_text(encoding="utf-8") == "keep"


def test_copy_rejects_symbolic_link_source(tmp_path: Path) -> None:
    if not hasattr(os, "symlink"):
        pytest.skip("symlink not supported on this platform")

    client = _make_client(tmp_path)
    session_id, sandbox = _create_session()
    outside_file = tmp_path / "outside.txt"
    outside_file.write_text("outside", encoding="utf-8")
    os.symlink(outside_file, sandbox / "linked.txt")

    response = client.post(
        f"/api/sessions/{session_id}/files/linked.txt/copy",
        headers=_auth(),
    )

    assert response.status_code == 400
    assert response.json()["detail"] == "Symbolic links are not supported"
    assert not (sandbox / "linked_copy.txt").exists()


def test_download_dir_returns_zip_archive(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    session_id, sandbox = _create_session()
    target_dir = sandbox / "docs"
    (target_dir / "nested").mkdir(parents=True)
    (target_dir / "readme.md").write_text("# hello", encoding="utf-8")
    (target_dir / "nested" / "notes.txt").write_text("notes", encoding="utf-8")

    response = client.get(
        f"/api/sessions/{session_id}/download-dir/docs",
        headers=_auth(),
    )

    assert response.status_code == 200
    assert response.headers["content-type"] == "application/zip"
    archive = zipfile.ZipFile(io.BytesIO(response.content))
    assert sorted(archive.namelist()) == ["nested/notes.txt", "readme.md"]
    assert archive.read("nested/notes.txt").decode("utf-8") == "notes"


def test_download_dir_skips_dependency_and_build_dirs(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    session_id, sandbox = _create_session()
    target_dir = sandbox / "app"
    target_dir.mkdir()
    (target_dir / "src").mkdir()
    (target_dir / "src" / "main.ts").write_text("console.log('ok')", encoding="utf-8")
    for ignored_name in ["node_modules", ".venv", ".git", ".next", "dist", "build", "__pycache__"]:
        ignored_dir = target_dir / ignored_name
        ignored_dir.mkdir()
        (ignored_dir / "ignored.txt").write_text("ignored", encoding="utf-8")

    response = client.get(
        f"/api/sessions/{session_id}/download-dir/app",
        headers=_auth(),
    )

    assert response.status_code == 200
    archive = zipfile.ZipFile(io.BytesIO(response.content))
    assert archive.namelist() == ["src/main.ts"]


def test_download_dir_rejects_symbolic_links(tmp_path: Path) -> None:
    if not hasattr(os, "symlink"):
        pytest.skip("symlink not supported on this platform")

    client = _make_client(tmp_path)
    session_id, sandbox = _create_session()
    target_dir = sandbox / "docs"
    target_dir.mkdir()
    outside_file = tmp_path / "outside.txt"
    outside_file.write_text("outside", encoding="utf-8")
    os.symlink(outside_file, target_dir / "linked.txt")

    response = client.get(
        f"/api/sessions/{session_id}/download-dir/docs",
        headers=_auth(),
    )

    assert response.status_code == 400
    assert response.json()["detail"] == "Symbolic links are not supported"


def test_rename_validates_name_and_conflicts(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    session_id, sandbox = _create_session()
    (sandbox / "a.txt").write_text("a", encoding="utf-8")
    (sandbox / "b.txt").write_text("b", encoding="utf-8")

    invalid_response = client.post(
        f"/api/sessions/{session_id}/files/a.txt/rename",
        headers=_auth(),
        json={"new_name": "../oops.txt"},
    )
    assert invalid_response.status_code == 400
    assert invalid_response.json()["detail"] == "Invalid new name"

    conflict_response = client.post(
        f"/api/sessions/{session_id}/files/a.txt/rename",
        headers=_auth(),
        json={"new_name": "b.txt"},
    )
    assert conflict_response.status_code == 409
    assert conflict_response.json()["detail"] == "Target already exists"


def test_read_file_serves_presentation_as_binary_download(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _make_client(tmp_path)
    session_id, sandbox = _create_session()
    original_guess_type = session_file_routes.mimetypes.guess_type

    def guess_type_without_pptm(path: str) -> tuple[str | None, str | None]:
        if path.endswith(".pptm"):
            return None, None
        return original_guess_type(path)

    monkeypatch.setattr(session_file_routes.mimetypes, "guess_type", guess_type_without_pptm)
    cases = [
        (
            "slides.pptx",
            b"fake-pptx",
            "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        ),
        (
            "slides.pptm",
            b"fake-pptm",
            "application/vnd.ms-powerpoint.presentation.macroEnabled.12",
        ),
    ]

    for file_name, content, content_type in cases:
        source = sandbox / file_name
        source.write_bytes(content)
        response = client.get(
            f"/api/sessions/{session_id}/files/{file_name}",
            headers=_auth(),
        )

        assert response.status_code == 200
        assert response.content == content
        assert response.headers["content-type"].startswith(content_type)
