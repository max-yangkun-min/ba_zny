from __future__ import annotations

import asyncio
import zipfile
from dataclasses import replace
from io import BytesIO
from pathlib import Path

import pytest
from fastapi import HTTPException, UploadFile
from fastapi.testclient import TestClient

from blade_agent.host.agent_board.models import AgentBoardProject
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_agent_board_store, get_engine, get_user_db
from blade_agent.server.routes import agent_board as agent_board_routes
from blade_agent.server.routes import _agent_board_bootstrap as bootstrap_routes
from blade_agent.server.routes import _agent_board_uploads as upload_routes
from blade_agent.server.routes._agent_board_uploads import (
    MAX_PROJECT_UPLOAD_FILES,
    write_project_uploads,
)
from auth_test_utils import get_current_auth_harness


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


def _auth(user_id: str = "u1") -> dict[str, str]:
    _ensure_user(user_id)
    token = get_current_auth_harness().issue_token(
        sub=user_id,
        preferred_username=f"user-{user_id}",
    )
    return {"Authorization": f"Bearer {token}"}


def _project(dir_path: str = "/root/upload-app") -> AgentBoardProject:
    return AgentBoardProject(
        id=42,
        user_id="u1",
        name="Upload App",
        description="",
        dir_path=dir_path,
        create_mode="blank",
        status="running",
        created_at="2026-01-01T00:00:00+00:00",
        updated_at="2026-01-01T00:00:00+00:00",
    )


@pytest.mark.asyncio
async def test_project_creation_upload_preserves_relative_markdown_path(
    tmp_path: Path,
) -> None:
    project_root = tmp_path / "upload-app"
    project_root.mkdir()
    upload = UploadFile(
        filename="docs/需求说明.md",
        file=BytesIO("# 需求\n".encode()),
    )

    uploaded = await write_project_uploads(project_root, [upload])

    assert uploaded == ["docs/需求说明.md"]
    assert (project_root / "docs" / "需求说明.md").read_text() == "# 需求\n"


def test_project_creation_upload_rejects_reserved_directory() -> None:
    upload = UploadFile(
        filename="项目资料/secret.txt",
        file=BytesIO(b"secret"),
    )

    with pytest.raises(HTTPException, match="平台保留目录"):
        upload_routes.validate_project_uploads([upload])


def test_create_project_route_keeps_uploaded_relative_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _make_client(tmp_path)
    bootstrap_uploads: list[str] = []

    def fake_start_bootstrap(
        _project: AgentBoardProject,
        _user_id: str,
        uploaded_files: list[str] | None = None,
        has_include: bool = False,
        model: str | None = None,
        enable_thinking: bool | None = None,
        auto_name: bool = False,
    ) -> str:
        del has_include, model, enable_thinking, auto_name
        bootstrap_uploads.extend(uploaded_files or [])
        return "bootstrap-session"

    monkeypatch.setattr(
        agent_board_routes, "_start_project_bootstrap", fake_start_bootstrap
    )

    response = client.post(
        "/api/agent-board/projects",
        headers=_auth(),
        data={
            "name": "Upload App",
            "description": "",
            "create_mode": "blank",
        },
        files={
            "files": ("docs/需求说明.md", "# 需求\n".encode(), "text/markdown")
        },
    )

    assert response.status_code == 200
    user_home = get_engine().session_manager.local_user_home("u1")
    assert (
        user_home / "projects" / "p-1" / "docs" / "需求说明.md"
    ).read_text() == "# 需求\n"
    assert bootstrap_uploads == ["docs/需求说明.md"]
    assert response.json()["dir_path"] == "/root/projects/p-1"


def test_create_project_rejects_reserved_directory_in_import_zip(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _make_client(tmp_path)
    archive = BytesIO()
    with zipfile.ZipFile(archive, "w") as zf:
        zf.writestr("demo/content/../项目资料/secret.txt", "secret")
        zf.writestr("demo/app.txt", "app")
    started: list[int] = []
    monkeypatch.setattr(
        agent_board_routes,
        "_start_project_bootstrap",
        lambda project, *_args, **_kwargs: started.append(project.id),
    )

    response = client.post(
        "/api/agent-board/projects",
        headers=_auth(),
        data={"name": "Imported App", "create_mode": "blank"},
        files={
            "import_zip": (
                "project.zip",
                archive.getvalue(),
                "application/zip",
            )
        },
    )

    assert response.status_code == 400
    assert response.json()["detail"] == "导入内容不能包含平台保留目录：项目资料"
    assert started == []


def test_create_project_route_passes_composer_model_to_bootstrap(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _make_client(tmp_path)
    monkeypatch.setattr(
        agent_board_routes, "validate_model_selection", lambda model: model
    )
    bootstrap_options: list[tuple[str | None, bool | None, bool]] = []

    def fake_start(
        *_args,
        model: str | None = None,
        enable_thinking: bool | None = None,
        auto_name: bool = False,
        **_kwargs,
    ) -> str:
        bootstrap_options.append((model, enable_thinking, auto_name))
        return "bootstrap-session"

    monkeypatch.setattr(agent_board_routes, "_start_project_bootstrap", fake_start)

    response = client.post(
        "/api/agent-board/projects",
        headers=_auth(),
        data={
            "name": "Composer App",
            "description": "统一输入框创建",
            "dir_path": "/root/composer-app",
            "create_mode": "blank",
            "model": "factory-model",
            "enable_thinking": "true",
            "auto_name": "true",
        },
    )

    assert response.status_code == 200
    assert response.json()["initialization_session_id"] == "bootstrap-session"
    assert bootstrap_options == [("factory-model", True, True)]


def test_create_project_route_rolls_back_when_bootstrap_creation_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _make_client(tmp_path)
    monkeypatch.setattr(
        agent_board_routes, "validate_model_selection", lambda model: model
    )

    def fail_bootstrap(*_args, **_kwargs) -> str:
        raise RuntimeError("session creation failed")

    monkeypatch.setattr(agent_board_routes, "_start_project_bootstrap", fail_bootstrap)

    with pytest.raises(RuntimeError, match="session creation failed"):
        client.post(
            "/api/agent-board/projects",
            headers=_auth(),
            json={
                "name": "Rollback App",
                "description": "创建失败时不残留",
                "create_mode": "blank",
                "model": "factory-model",
            },
        )

    assert get_agent_board_store().list_for_user("u1") == []
    assert not (
        get_engine().session_manager.local_user_home("u1") / "projects" / "p-1"
    ).exists()


def test_create_project_route_does_not_apply_legacy_model_allowlist(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _make_client(tmp_path)
    monkeypatch.setattr(
        agent_board_routes, "validate_model_selection", lambda model: model
    )
    monkeypatch.setenv("BLADE_ALLOWED_MODELS", "allowed-model")
    seen_models: list[str | None] = []

    def fake_start(*_args, model=None, **_kwargs) -> str:
        if len(_args) >= 6:
            model = _args[4]
        seen_models.append(model)
        return "bootstrap-session"

    monkeypatch.setattr(agent_board_routes, "_start_project_bootstrap", fake_start)

    response = client.post(
        "/api/agent-board/projects",
        headers=_auth(),
        json={
            "name": "Allowed App",
            "description": "不裁剪网关模型",
            "dir_path": "/root/rejected-app",
            "create_mode": "blank",
            "model": "forbidden-model",
        },
    )

    assert response.status_code == 200
    assert seen_models == ["forbidden-model"]


def test_create_project_route_rejects_too_many_uploaded_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _make_client(tmp_path)
    monkeypatch.setattr(
        agent_board_routes, "_start_project_bootstrap", lambda *_args, **_kwargs: "bootstrap-session"
    )

    files = [
        ("files", (f"src/file-{index}.txt", b"x", "text/plain"))
        for index in range(MAX_PROJECT_UPLOAD_FILES + 1)
    ]
    response = client.post(
        "/api/agent-board/projects",
        headers=_auth(),
        data={
            "name": "Too Many Files",
            "description": "",
            "dir_path": "/root/too-many-files",
            "create_mode": "blank",
        },
        files=files,
    )

    assert response.status_code == 413
    assert response.json()["detail"] == "上传文件过多：最多 1000 个，当前 1001 个"


def test_create_project_route_rejects_oversized_uploaded_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _make_client(tmp_path)
    monkeypatch.setattr(
        agent_board_routes, "_start_project_bootstrap", lambda *_args, **_kwargs: "bootstrap-session"
    )
    monkeypatch.setattr(upload_routes, "MAX_PROJECT_UPLOAD_FILE_SIZE", 1024)

    response = client.post(
        "/api/agent-board/projects",
        headers=_auth(),
        data={
            "name": "Oversized File",
            "description": "",
            "dir_path": "/root/oversized-file",
            "create_mode": "blank",
        },
        files={
            "files": (
                "large.bin",
                b"x" * 1025,
                "application/octet-stream",
            )
        },
    )

    assert response.status_code == 413
    assert response.json()["detail"] == "文件 large.bin 超过 500 MB 限制，当前 1.0 KB"


@pytest.mark.asyncio
async def test_project_bootstrap_mirrors_uploaded_files_before_chat(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    user_home = tmp_path / "home"
    project_root = user_home / "upload-app"
    session_workspace = tmp_path / "sessions" / "bootstrap-session"
    (project_root / "docs").mkdir(parents=True)
    (project_root / "docs" / "需求说明.md").write_text("# 需求\n")
    chat_messages: list[str] = []
    prepared: list[tuple[Path, str]] = []
    created_intents: list[str] = []
    renamed_projects: list[tuple[int, str, str]] = []
    emitted_updates: list[dict[str, object]] = []

    class FakeSessionManager:
        def sandbox_workspace_for_session(self, session_id: str) -> Path:
            assert session_id == "bootstrap-session"
            return session_workspace

    class FakeEngine:
        session_manager = FakeSessionManager()

        def create_session(self, **kwargs: object) -> str:
            created_intents.append(str(kwargs.get("intent")))
            return "bootstrap-session"

        async def chat(self, _session_id: str, message: str, **_kwargs: object) -> None:
            assert prepared == [(session_workspace, "main")]
            assert (
                session_workspace / "项目资料" / "docs" / "需求说明.md"
            ).read_text() == "# 需求\n"
            assert not (session_workspace / "docs" / "需求说明.md").exists()
            chat_messages.append(message)

        def take_pending_session_title(self, session_id: str) -> dict[str, str]:
            assert session_id == "bootstrap-session"
            return {"first_user_input": "开发上传应用"}

        async def finalize_pending_session_title(
            self, session_id: str, pending: dict[str, str]
        ) -> str:
            assert session_id == "bootstrap-session"
            assert pending["first_user_input"] == "开发上传应用"
            return "上传资料管理应用"

    class FakeStore:
        def add_session(self, **_kwargs: object) -> None:
            return None

        def get_for_user(self, project_id: int, user_id: str) -> AgentBoardProject:
            assert (project_id, user_id) == (42, "u1")
            return _project()

        def update_for_user(
            self, project_id: int, user_id: str, *, name: str
        ) -> AgentBoardProject:
            renamed_projects.append((project_id, user_id, name))
            return replace(_project(), name=name)

    class FakeSocket:
        async def emit(self, event: str, payload: object, **_kwargs: object) -> None:
            if event == "session:updated" and isinstance(payload, dict):
                emitted_updates.append(payload)
            return None

    class FakeBridge:
        chat_ended = True

    background_sessions: dict[str, asyncio.Task[None]] = {}

    monkeypatch.setattr(bootstrap_routes, "get_engine", lambda: FakeEngine())
    monkeypatch.setattr(bootstrap_routes, "get_agent_board_store", lambda: FakeStore())
    monkeypatch.setattr(bootstrap_routes, "get_socketio_server", lambda: FakeSocket())
    monkeypatch.setattr(
        bootstrap_routes, "create_socket_bridge", lambda *_args: FakeBridge()
    )
    monkeypatch.setattr(
        bootstrap_routes, "get_background_sessions", lambda: background_sessions
    )
    monkeypatch.setattr(
        bootstrap_routes.LocalProjectRepository,
        "prepare_session_worktree",
        lambda _self, workspace, branch: prepared.append((workspace, branch)),
    )
    monkeypatch.setattr(
        agent_board_routes, "_get_user_home_or_raise", lambda _user_id: user_home
    )

    session_id = agent_board_routes._start_project_bootstrap(
        _project(), "u1", uploaded_files=["docs/需求说明.md"], auto_name=True
    )

    assert session_id == "bootstrap-session"
    await background_sessions[session_id]
    assert "项目资料/docs/需求说明.md" in chat_messages[0]
    assert created_intents == [""]
    assert renamed_projects == [(42, "u1", "上传资料管理应用")]
    assert emitted_updates == [
        {
            "session_id": "bootstrap-session",
            "intent": "上传资料管理应用",
            "project_id": 42,
            "project_name": "上传资料管理应用",
        },
        {
            "session_id": "bootstrap-session",
            "intent": "上传资料管理应用",
            "project_id": 42,
            "project_name": "上传资料管理应用",
        },
    ]


@pytest.mark.asyncio
async def test_project_bootstrap_does_not_copy_uploads_into_active_agents_dir(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    user_home = tmp_path / "home"
    project_root = user_home / "upload-app"
    session_workspace = tmp_path / "sessions" / "bootstrap-session"
    (project_root / ".agents" / "skills" / "agent_board").mkdir(parents=True)
    (project_root / ".agents" / "skills" / "agent_board" / "SKILL.md").write_text(
        "stale skill"
    )
    chat_messages: list[str] = []

    class FakeSessionManager:
        def sandbox_workspace_for_session(self, _session_id: str) -> Path:
            return session_workspace

    class FakeEngine:
        session_manager = FakeSessionManager()

        def create_session(self, **_kwargs: object) -> str:
            return "bootstrap-session"

        async def chat(self, _session_id: str, message: str, **_kwargs: object) -> None:
            assert not (
                session_workspace / ".agents" / "skills" / "agent_board" / "SKILL.md"
            ).exists()
            assert (
                session_workspace
                / "项目资料"
                / ".agents"
                / "skills"
                / "agent_board"
                / "SKILL.md"
            ).read_text() == "stale skill"
            chat_messages.append(message)

        def take_pending_session_title(self, _session_id: str) -> None:
            return None

        async def finalize_pending_session_title(
            self, _session_id: str, _pending: object
        ) -> None:
            return None

    class FakeStore:
        def add_session(self, **_kwargs: object) -> None:
            return None

    class FakeSocket:
        async def emit(self, *_args: object, **_kwargs: object) -> None:
            return None

    class FakeBridge:
        chat_ended = True

    background_sessions: dict[str, asyncio.Task[None]] = {}
    monkeypatch.setattr(bootstrap_routes, "get_engine", lambda: FakeEngine())
    monkeypatch.setattr(bootstrap_routes, "get_agent_board_store", lambda: FakeStore())
    monkeypatch.setattr(bootstrap_routes, "get_socketio_server", lambda: FakeSocket())
    monkeypatch.setattr(
        bootstrap_routes, "create_socket_bridge", lambda *_args: FakeBridge()
    )
    monkeypatch.setattr(
        bootstrap_routes, "get_background_sessions", lambda: background_sessions
    )
    monkeypatch.setattr(
        bootstrap_routes.LocalProjectRepository,
        "prepare_session_worktree",
        lambda _self, _workspace, _branch: None,
    )
    monkeypatch.setattr(
        agent_board_routes, "_get_user_home_or_raise", lambda _user_id: user_home
    )

    session_id = agent_board_routes._start_project_bootstrap(
        _project(),
        "u1",
        uploaded_files=[".agents/skills/agent_board/SKILL.md"],
    )

    await background_sessions[session_id]
    assert "项目资料/.agents/skills/agent_board/SKILL.md" in chat_messages[0]
