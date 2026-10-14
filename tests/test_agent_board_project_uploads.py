from __future__ import annotations

import json
import asyncio
import zipfile
from io import BytesIO
from pathlib import Path

import pytest
from fastapi import HTTPException, UploadFile
from fastapi.testclient import TestClient

from blade_agent.host.agent_board.models import AgentBoardProject
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_agent_board_store, get_engine, get_user_db
from blade_agent.server.routes import agent_board as agent_board_routes
from blade_agent.server.routes import agent_board_git as agent_board_git_routes
from blade_agent.server.routes import _agent_board_bootstrap as bootstrap_routes
from blade_agent.server.routes import _agent_board_uploads as upload_routes
from blade_agent.server.routes._agent_board_uploads import (
    MAX_PROJECT_UPLOAD_FILES,
    write_project_uploads,
)
from blade_agent.server.routes._agent_board_messages import ProjectBootstrapOrigin
from blade_agent.server.routes._agent_board_runtime_binding import ProjectRuntime
from auth_test_utils import get_current_auth_harness


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    app = create_app(workspace=workspace)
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


def _project(
    workspace_path: str = "/root/upload-app",
    *,
    name: str = "Upload App",
) -> AgentBoardProject:
    return AgentBoardProject(
        id=42,
        user_id="u1",
        name=name,
        description="",
        workspace_path=workspace_path,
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


def test_ai_title_does_not_overwrite_manual_project_rename() -> None:
    project = _project(name="")

    class Store:
        def update_name_if_matches(
            self,
            _project_id: int,
            _user_id: str,
            *,
            expected_name: str,
            name: str,
        ) -> None:
            assert expected_name == ""
            assert name == "AI 生成名称"
            return None

    renamed = bootstrap_routes.rename_unnamed_project(
        Store(),  # type: ignore[arg-type]
        project,
        "AI 生成名称",
    )

    assert renamed is None


@pytest.mark.parametrize(
    "path",
    [
        "../important.txt",
        r"root/..\important.txt",
        r"C:\Users\alice\important.txt",
    ],
)
def test_project_creation_upload_rejects_cross_platform_escape(path: str) -> None:
    with pytest.raises(HTTPException, match="不能跳出项目文件夹"):
        upload_routes.validate_project_content_path(path)


def test_daemon_project_export_is_rejected_before_streaming(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _make_client(tmp_path)
    monkeypatch.setattr(
        agent_board_routes,
        "_get_project_or_404",
        lambda *_args: _project(r"C:\Users\alice\project"),
    )
    async def project_runtime(*_args: object) -> ProjectRuntime:
        return ProjectRuntime(
            runtime_type="daemon",
            home_path=r"C:\Users\alice",
            daemon_id="desktop-a",
            daemon_os="windows",
        )

    monkeypatch.setattr(
        agent_board_routes,
        "project_runtime",
        project_runtime,
    )

    response = client.get("/api/agent-board/projects/42/export", headers=_auth())

    assert response.status_code == 409
    assert "桌面项目暂不支持直接导出" in response.json()["detail"]


@pytest.mark.asyncio
async def test_project_directory_uses_project_bound_daemon(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime = ProjectRuntime(
        runtime_type="daemon",
        home_path=r"C:\Users\alice",
        daemon_id="desktop-a",
        daemon_os="windows",
    )
    calls: list[tuple[str, str, str]] = []

    async def daemon_project(*_args: object):  # noqa: ANN202
        return _project(r"C:\Users\alice\project"), runtime

    monkeypatch.setattr(
        agent_board_git_routes,
        "_daemon_project",
        daemon_project,
    )

    async def fake_daemon_request(
        selected_runtime: ProjectRuntime,
        method: str,
        params: dict[str, str],
    ):
        calls.append(
            (
                selected_runtime.daemon_id or "",
                params["path"],
                params["root"],
            )
        )
        assert method == "list_dir"
        return [{"name": "src", "is_dir": True}, {"name": ".git", "is_dir": True}]

    monkeypatch.setattr(
        agent_board_git_routes,
        "daemon_request",
        fake_daemon_request,
    )

    result = await agent_board_git_routes.list_project_dir(
        42,
        r"C:\Users\alice\project",
        "u1",
    )

    assert calls == [
        (
            "desktop-a",
            r"C:\Users\alice\project",
            r"C:\Users\alice\project",
        )
    ]
    assert result == [
        {
            "name": "src",
            "path": r"C:\Users\alice\project\src",
            "is_dir": True,
        }
    ]


def test_create_project_route_keeps_uploaded_relative_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _make_client(tmp_path)
    bootstrap_uploads: list[str] = []
    bootstrap_origins: list[ProjectBootstrapOrigin] = []

    async def fake_start_bootstrap(
        _project: AgentBoardProject,
        _user_id: str,
        uploaded_files: list[str] | None = None,
        has_include: bool = False,
        model: str | None = None,
        enable_thinking: bool | None = None,
        runtime: object | None = None,
        origin: ProjectBootstrapOrigin = ProjectBootstrapOrigin.NEW,
        template_name: str = "",
        original_requirement: str = "",
        **_kwargs: object,
    ) -> str:
        del (
            has_include,
            model,
            enable_thinking,
            runtime,
            template_name,
            original_requirement,
        )
        bootstrap_uploads.extend(uploaded_files or [])
        bootstrap_origins.append(origin)
        return "bootstrap-session"

    monkeypatch.setattr(
        agent_board_routes, "_start_project_bootstrap", fake_start_bootstrap
    )
    monkeypatch.setattr(
        agent_board_routes,
        "_new_project_workspace_name",
        lambda: "project-internal-id",
    )

    response = client.post(
        "/api/agent-board/projects",
        headers=_auth(),
        data={
            "name": "客户端不能指定首名",
            "description": "",
            "create_mode": "blank",
            "auto_name": "false",
        },
        files={"files": ("docs/需求说明.md", "# 需求\n".encode(), "text/markdown")},
    )

    assert response.status_code == 200
    user_home = get_engine().session_manager.local_user_home("u1")
    relative_root = response.json()["workspace_path"].removeprefix("/root/")
    assert (
        user_home / relative_root / "docs" / "需求说明.md"
    ).read_text() == "# 需求\n"
    assert bootstrap_uploads == ["docs/需求说明.md"]
    assert bootstrap_origins == [ProjectBootstrapOrigin.NEW]
    assert response.json()["name"] == ""
    assert response.json()["workspace_path"] == "/root/projects/project-internal-id"


def test_create_project_route_marks_uploaded_folder_import(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _make_client(tmp_path)
    bootstrap_origins: list[ProjectBootstrapOrigin] = []

    async def fake_start(*_args, **kwargs) -> str:
        bootstrap_origins.append(kwargs["origin"])
        return "bootstrap-session"

    monkeypatch.setattr(agent_board_routes, "_start_project_bootstrap", fake_start)

    response = client.post(
        "/api/agent-board/projects",
        headers=_auth(),
        data={
            "description": "",
            "create_mode": "blank",
            "import_uploaded_folder": "true",
        },
        files={"files": ("src/main.ts", b"export {}", "text/typescript")},
    )

    assert response.status_code == 200
    assert bootstrap_origins == [ProjectBootstrapOrigin.UPLOAD]


def test_create_project_route_passes_template_context_to_bootstrap(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _make_client(tmp_path)
    refs = [{"provider": "skill", "id": "develop-skill", "label": "开发技能"}]
    bootstrap_context: list[tuple[str, str]] = []

    async def fake_start(*_args, **kwargs) -> str:
        assert kwargs["refs"] == refs
        bootstrap_context.append(
            (kwargs["template_name"], kwargs["original_requirement"])
        )
        return "bootstrap-session"

    monkeypatch.setattr(agent_board_routes, "_start_project_bootstrap", fake_start)

    response = client.post(
        "/api/agent-board/projects",
        headers=_auth(),
        data={
            "description": "模板宣传摘要",
            "create_mode": "blank",
            "refs": json.dumps(refs),
            "template_name": "智能排班",
            "original_requirement": "做一个支持夜班规则的护士排班系统。",
        },
    )

    assert response.status_code == 200
    assert bootstrap_context == [("智能排班", "做一个支持夜班规则的护士排班系统。")]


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
    assert response.json()["detail"] == "导入内容不能跳出项目文件夹"
    assert started == []


def test_create_project_route_passes_composer_model_to_bootstrap(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _make_client(tmp_path)
    monkeypatch.setattr(
        agent_board_routes,
        "validate_model_selection",
        lambda model, user_id=None: model,
    )
    bootstrap_options: list[tuple[str | None, bool | None]] = []

    async def fake_start(
        *_args,
        model: str | None = None,
        enable_thinking: bool | None = None,
        **_kwargs,
    ) -> str:
        bootstrap_options.append((model, enable_thinking))
        return "bootstrap-session"

    monkeypatch.setattr(agent_board_routes, "_start_project_bootstrap", fake_start)

    response = client.post(
        "/api/agent-board/projects",
        headers=_auth(),
        data={
            "name": "Composer App",
            "description": "统一输入框创建",
            "workspace_path": "/root/composer-app",
            "create_mode": "blank",
            "model": "factory-model",
            "enable_thinking": "true",
            "auto_name": "false",
        },
    )

    assert response.status_code == 200
    assert response.json()["name"] == ""
    assert response.json()["initialization_session_id"] == "bootstrap-session"
    assert bootstrap_options == [("factory-model", True)]


def test_create_project_route_rolls_back_when_bootstrap_creation_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _make_client(tmp_path)
    monkeypatch.setattr(
        agent_board_routes,
        "validate_model_selection",
        lambda model, user_id=None: model,
    )
    monkeypatch.setattr(
        agent_board_routes, "_new_project_workspace_name", lambda: "p-1"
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


def test_create_project_route_rolls_back_when_project_insert_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _make_client(tmp_path)
    monkeypatch.setattr(
        agent_board_routes,
        "validate_model_selection",
        lambda model, user_id=None: model,
    )
    monkeypatch.setattr(
        agent_board_routes,
        "_new_project_workspace_name",
        lambda: "insert-failure",
    )

    class FailingStore:
        def list_for_user(self, _user_id: str) -> list[object]:
            return []

        def create(self, **_kwargs: object) -> None:
            raise RuntimeError("database write failed")

    monkeypatch.setattr(
        agent_board_routes,
        "get_agent_board_store",
        lambda: FailingStore(),
    )

    with pytest.raises(RuntimeError, match="database write failed"):
        client.post(
            "/api/agent-board/projects",
            headers=_auth(),
            json={
                "name": "Insert Failure",
                "description": "数据库失败时清理目录",
                "create_mode": "blank",
                "model": "factory-model",
            },
        )

    assert not (
        get_engine().session_manager.local_user_home("u1")
        / "projects"
        / "insert-failure"
    ).exists()


def test_create_project_route_does_not_apply_legacy_model_allowlist(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _make_client(tmp_path)
    monkeypatch.setattr(
        agent_board_routes,
        "validate_model_selection",
        lambda model, user_id=None: model,
    )
    monkeypatch.setenv("BLADE_ALLOWED_MODELS", "allowed-model")
    seen_models: list[str | None] = []

    async def fake_start(*_args, model=None, **_kwargs) -> str:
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
            "workspace_path": "/root/rejected-app",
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
        agent_board_routes,
        "_start_project_bootstrap",
        lambda *_args, **_kwargs: "bootstrap-session",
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
            "workspace_path": "/root/too-many-files",
            "create_mode": "blank",
        },
        files=files,
    )

    assert response.status_code == 413
    assert response.json()["detail"] == (
        f"上传文件过多：最多 {MAX_PROJECT_UPLOAD_FILES} 个，"
        f"当前 {MAX_PROJECT_UPLOAD_FILES + 1} 个"
    )


def test_create_project_route_rejects_oversized_uploaded_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _make_client(tmp_path)
    monkeypatch.setattr(
        agent_board_routes,
        "_start_project_bootstrap",
        lambda *_args, **_kwargs: "bootstrap-session",
    )
    monkeypatch.setattr(upload_routes, "MAX_PROJECT_UPLOAD_FILE_SIZE", 1024)

    response = client.post(
        "/api/agent-board/projects",
        headers=_auth(),
        data={
            "name": "Oversized File",
            "description": "",
            "workspace_path": "/root/oversized-file",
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


def test_daemon_project_upload_enforces_shared_rpc_limit(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from blade_agent.server.routes import _session_daemon_files

    client = _make_client(tmp_path)
    runtime = ProjectRuntime(
        runtime_type="daemon",
        home_path="/home/alice",
        daemon_id="desktop-a",
        daemon_os="linux",
    )
    write_calls: list[dict[str, object]] = []

    async def fake_daemon_request(
        _runtime: ProjectRuntime,
        method: str,
        params: dict[str, object],
        **_kwargs: object,
    ) -> dict[str, object]:
        if method == "path_info":
            path = str(params["path"])
            if path == "/home/alice/projects":
                return {
                    "exists": True,
                    "is_dir": True,
                    "canonical_path": path,
                }
            return {"exists": False, "is_dir": False, "canonical_path": ""}
        if method == "write_file":
            write_calls.append(params)
        return {}

    async def default_project_runtime(_user_id: str) -> ProjectRuntime:
        return runtime

    monkeypatch.setattr(
        agent_board_routes,
        "default_project_runtime",
        default_project_runtime,
    )
    monkeypatch.setattr(
        agent_board_routes,
        "daemon_request",
        fake_daemon_request,
    )
    monkeypatch.setattr(_session_daemon_files, "MAX_DAEMON_RPC_FILE_SIZE", 4)

    response = client.post(
        "/api/agent-board/projects",
        headers=_auth(),
        data={
            "name": "Daemon Upload",
            "description": "",
            "create_mode": "blank",
        },
        files={
            "files": (
                "large.bin",
                b"12345",
                "application/octet-stream",
            )
        },
    )

    assert response.status_code == 413
    assert "daemon" in response.json()["detail"]
    assert write_calls == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("session_title", "project_name"),
    [("上传资料管理应用", ""), (None, "资料管理"), (None, "")],
    ids=["session-title", "project-title-only", "no-title"],
)
async def test_project_bootstrap_reads_uploaded_files_in_project_workspace(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
    session_title: str | None, project_name: str,
) -> None:
    user_home = tmp_path / "home"
    project_root = user_home / "upload-app"
    (project_root / "docs").mkdir(parents=True)
    (project_root / "docs" / "需求说明.md").write_text("# 需求\n")
    chat_messages: list[str] = []
    created_intents: list[str] = []
    renamed_projects: list[tuple[int, str, str]] = []
    emitted_updates: list[dict[str, object]] = []
    emitted_rooms: list[object] = []

    class FakeSessionManager:
        def clear_standalone_workspace_path(self, _session_id: str) -> None:
            return None

    class FakeEngine:
        session_manager = FakeSessionManager()

        def create_session(self, **kwargs: object) -> str:
            created_intents.append(str(kwargs.get("intent")))
            return "bootstrap-session"

        async def chat(self, _session_id: str, message: str, **_kwargs: object) -> None:
            assert (project_root / "docs" / "需求说明.md").read_text() == "# 需求\n"
            chat_messages.append(message)

        def take_pending_session_title(self, session_id: str) -> dict[str, str]:
            raise AssertionError("R4 owns runner title generation")

        async def finalize_pending_session_title(
            self, session_id: str, pending: dict[str, str]
        ) -> str | None:
            assert session_id == "bootstrap-session"
            assert pending["first_user_input"] == "开发上传应用"
            return session_title

    class FakeStore:
        def get_by_session(self, _session_id: str):
            with pytest.raises(RuntimeError, match="no running event loop"):
                asyncio.get_running_loop()
            return _project(name=project_name)
        def add_session(self, **_kwargs: object) -> None:
            return None

        def update_name_if_matches(
            self,
            project_id: int,
            user_id: str,
            *,
            expected_name: str,
            name: str,
        ) -> AgentBoardProject:
            raise AssertionError("session title must not rename project")

    class FakeSocket:
        async def emit(self, event: str, payload: object, **_kwargs: object) -> None:
            if event == "session:updated" and isinstance(payload, dict):
                emitted_updates.append(payload)
                emitted_rooms.append(_kwargs.get("room"))
            return None

    background_sessions: dict[str, asyncio.Task[None]] = {}

    monkeypatch.setattr(bootstrap_routes, "get_engine", lambda: FakeEngine())
    monkeypatch.setattr(bootstrap_routes, "get_agent_board_store", lambda: FakeStore())
    monkeypatch.setattr(bootstrap_routes, "get_socketio_server", lambda: FakeSocket())
    monkeypatch.setattr(
        bootstrap_routes, "get_background_sessions", lambda: background_sessions
    )
    monkeypatch.setattr(
        agent_board_routes, "_get_user_home_or_raise", lambda _user_id: user_home
    )

    session_id = await agent_board_routes._start_project_bootstrap(
        _project(name=""),
        "u1",
        uploaded_files=["docs/需求说明.md"],
        runtime=ProjectRuntime(
            runtime_type="sandbox", home_path="/root", host_home=user_home
        ),
    )

    assert session_id == "bootstrap-session"
    await background_sessions[session_id]
    assert "./docs/需求说明.md" in chat_messages[0]
    assert created_intents == [""]
    assert renamed_projects == []
    # Runner finalization publishes titles through the durable log. The local
    # observer must neither generate nor broadcast a competing title update.
    assert emitted_updates == []
    assert emitted_rooms == []




@pytest.mark.asyncio
async def test_project_bootstrap_does_not_copy_project_files(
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

        def clear_standalone_workspace_path(self, _session_id: str) -> None:
            return None

    class FakeEngine:
        session_manager = FakeSessionManager()

        def create_session(self, **_kwargs: object) -> str:
            return "bootstrap-session"

        async def chat(self, _session_id: str, message: str, **_kwargs: object) -> None:
            assert not session_workspace.exists()
            assert (
                project_root / ".agents" / "skills" / "agent_board" / "SKILL.md"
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

    background_sessions: dict[str, asyncio.Task[None]] = {}
    monkeypatch.setattr(bootstrap_routes, "get_engine", lambda: FakeEngine())
    monkeypatch.setattr(bootstrap_routes, "get_agent_board_store", lambda: FakeStore())
    monkeypatch.setattr(bootstrap_routes, "get_socketio_server", lambda: FakeSocket())
    monkeypatch.setattr(
        bootstrap_routes, "get_background_sessions", lambda: background_sessions
    )
    monkeypatch.setattr(
        agent_board_routes, "_get_user_home_or_raise", lambda _user_id: user_home
    )

    session_id = await agent_board_routes._start_project_bootstrap(
        _project(),
        "u1",
        uploaded_files=[".agents/skills/agent_board/SKILL.md"],
        runtime=ProjectRuntime(
            runtime_type="sandbox", home_path="/root", host_home=user_home
        ),
    )

    await background_sessions[session_id]
    assert "./.agents/skills/agent_board/SKILL.md" in chat_messages[0]


@pytest.mark.asyncio
async def test_cancelled_project_creation_waits_for_write_then_rolls_back(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """取消 asyncio waiter 不能让仍在运行的文件写入绕过补偿。"""
    import threading
    from types import SimpleNamespace

    from blade_agent.host.agent_board import AgentBoardStore
    from blade_agent.server.auth import AuthenticatedUser

    home = tmp_path / "home"
    home.mkdir()
    store = AgentBoardStore(tmp_path / "board.sqlite")
    entered = asyncio.Event()
    release = threading.Event()
    loop = asyncio.get_running_loop()

    async def runtime(_user_id):
        return ProjectRuntime(
            runtime_type="sandbox", home_path="/root", user_id="u1", host_home=home
        )

    async def members(*_args):
        return []

    async def request_json():
        return {"create_mode": "blank"}

    def write_uploads(root, _files):
        loop.call_soon_threadsafe(entered.set)
        assert release.wait(5), "test did not release worker"
        (root / "uploaded.txt").write_text("finished after cancellation")
        return ["uploaded.txt"]

    monkeypatch.setattr(agent_board_routes, "default_project_runtime", runtime)
    monkeypatch.setattr(agent_board_routes, "resolve_member_ids", members)
    monkeypatch.setattr(agent_board_routes, "resolve_bootstrap_model", lambda _: None)
    monkeypatch.setattr(agent_board_routes, "get_agent_board_store", lambda: store)
    monkeypatch.setattr(agent_board_routes, "write_project_uploads_sync", write_uploads)
    request = SimpleNamespace(headers={}, json=request_json)
    auth = AuthenticatedUser(user_id="u1", username="u1", avatar_url="", token="")
    task = asyncio.create_task(agent_board_routes.create_project(request, auth))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        task.cancel()
    finally:
        release.set()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, 2)
    assert store.list_for_user("u1") == []
    assert list((home / "projects").iterdir()) == []
