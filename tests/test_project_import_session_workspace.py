from __future__ import annotations

import pytest

import io
import json
import tarfile
from pathlib import Path

from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_agent_board_store, get_engine, get_user_db
from blade_agent.server.routes import agent_board


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    return TestClient(create_app(workspace=workspace))


def _auth(user_id: str = "u1") -> dict[str, str]:
    user_db = get_user_db()
    if user_db.get_by_id(user_id) is None:
        user_db.ensure_casdoor_user(user_id, f"user-{user_id}")
    token = get_current_auth_harness().issue_token(
        sub=user_id,
        preferred_username=f"user-{user_id}",
    )
    return {"Authorization": f"Bearer {token}"}


def _add_json(tar: tarfile.TarFile, name: str, payload: object) -> None:
    raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    info = tarfile.TarInfo(name)
    info.size = len(raw)
    tar.addfile(info, io.BytesIO(raw))


def _add_file(tar: tarfile.TarFile, name: str, text: str) -> None:
    raw = text.encode("utf-8")
    info = tarfile.TarInfo(name)
    info.size = len(raw)
    tar.addfile(info, io.BytesIO(raw))


def _build_archive() -> bytes:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as tar:
        _add_json(
            tar,
            "export/manifest.json",
            {
                "version": 1,
                "project": {
                    "name": "导入项目",
                    "description": "",
                    "workspace_path": "/root/exported-app",
                    "create_mode": "local",
                },
                "workspace_paths": [],
            },
        )
        _add_json(tar, "export/agent_configs.json", [])
        _add_json(
            tar,
            "export/board_sessions.json",
            [
                {
                    "session_id": "old-session",
                    "session_type": "conversation",
                    "label": "开发对话",
                    "solution_id": "general_chat",
                    "biz_role_id": "default",
                }
            ],
        )
        _add_json(tar, "export/tasks.json", [])
        _add_json(tar, "export/task_events.json", [])
        _add_file(tar, "export/project_files/app.txt", "restored\n")
        _add_file(tar, "export/sessions/old-session/.blade/history.jsonl", "")
        _add_file(
            tar,
            "export/sessions/old-session/.blade/session-skills/.sources.json",
            "[]",
        )
        _add_file(
            tar,
            "export/sessions/old-session/.blade/session-skills/local/ping/SKILL.md",
            "---\nname: local/ping\ndescription: 回复 pong\n---\npong\n",
        )
    return buffer.getvalue()


def test_imported_sessions_use_project_workspace(tmp_path: Path, monkeypatch) -> None:
    broadcasts: list[tuple[str, str]] = []

    async def record_broadcast(user_id: str, session_id: str) -> None:
        broadcasts.append((user_id, session_id))

    monkeypatch.setattr(
        agent_board,
        "broadcast_user_session_created",
        record_broadcast,
    )
    client = _make_client(tmp_path)

    response = client.post(
        "/api/agent-board/projects/import",
        headers=_auth(),
        files={"file": ("project.tar.gz", _build_archive(), "application/gzip")},
        data={"workspace_path": "/root/imported-app"},
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["session_count"] == 1
    store = get_agent_board_store()
    engine = get_engine()
    linked = store.list_sessions(body["project_id"])
    assert len(linked) == 1
    session_id = linked[0].session_id
    assert broadcasts == [("u1", session_id)]
    assert engine.session_manager.index.get(session_id).workspace_path is None
    workspace = engine.session_manager.sandbox_workspace_for_session(session_id)
    assert (workspace / "app.txt").read_text(encoding="utf-8") == "restored\n"
    skill_root = engine.session_manager.sandbox_skill_root(session_id)
    assert (
        (skill_root / "local" / "ping" / "SKILL.md")
        .read_text(encoding="utf-8")
        .startswith("---\nname: local/ping")
    )
    assert "local/ping" in [
        item.skill_id for item in engine.skill_registry.get_session_skills(skill_root)
    ]


def _build_board_hierarchy_archive() -> bytes:
    """一次导出里包含：发起对话、它派生的看板对话，以及这条对话对应的任务。"""
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as tar:
        _add_json(
            tar,
            "export/manifest.json",
            {
                "version": 1,
                "project": {
                    "name": "带看板的项目",
                    "description": "",
                    "workspace_path": "/root/exported-board",
                    "create_mode": "local",
                },
                "workspace_paths": [],
            },
        )
        _add_json(tar, "export/agent_configs.json", [])
        _add_json(
            tar,
            "export/board_sessions.json",
            [
                {
                    "session_id": "old-origin",
                    "session_type": "conversation",
                    "label": "梳理借阅流程",
                    "solution_id": "general_chat",
                    "biz_role_id": "default",
                },
                {
                    "session_id": "old-board",
                    "session_type": "agent_board_task",
                    "label": "看板任务 - 建借阅表",
                    "solution_id": "general_chat",
                    "biz_role_id": "default",
                    "board_task_id": 41,
                    "board_task_origin_session_id": "old-origin",
                },
            ],
        )
        _add_json(
            tar,
            "export/tasks.json",
            [
                {
                    "id": 41,
                    "title": "建借阅表",
                    "description": "",
                    "status": "not_started",
                    "assignee_type": "agent",
                    "assignee_name": "default",
                    "session_id": "old-board",
                }
            ],
        )
        _add_json(tar, "export/task_events.json", [])
        _add_file(tar, "export/project_files/app.txt", "restored\n")
        for session_id in ("old-origin", "old-board"):
            _add_file(tar, f"export/sessions/{session_id}/.blade/history.jsonl", "")
            _add_file(
                tar,
                f"export/sessions/{session_id}/.blade/session-skills/.sources.json",
                "[]",
            )
    return buffer.getvalue()


def test_import_remaps_board_session_hierarchy(tmp_path: Path) -> None:
    """导入会重编号会话和任务 ID，看板对话和发起对话的从属关系要跟着改写。

    这层关系导出后无法从别处倒推（运行记录不进归档），导入时丢了就永远回不来，
    侧栏里那条看板对话会变成一条来路不明的根对话。
    """
    client = _make_client(tmp_path)

    response = client.post(
        "/api/agent-board/projects/import",
        headers=_auth(),
        files={
            "file": (
                "project.tar.gz",
                _build_board_hierarchy_archive(),
                "application/gzip",
            )
        },
        data={"workspace_path": "/root/imported-board"},
    )

    assert response.status_code == 200, response.text
    project_id = response.json()["project_id"]
    store = get_agent_board_store()
    links = {item.label: item for item in store.list_sessions(project_id)}
    origin = links["梳理借阅流程"]
    board = links["看板任务 - 建借阅表"]
    imported_task = store.list_tasks(project_id)[0]

    assert board.board_task_origin_session_id == origin.session_id
    assert board.board_task_id == imported_task.id
    assert board.board_task_id != 41
    assert origin.board_task_id is None
    assert origin.board_task_origin_session_id is None


def test_project_preview_requires_login(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    files = {"file": ("project.tar.gz", _build_archive(), "application/gzip")}
    assert (
        client.post("/api/agent-board/projects/import/preview", files=files).status_code
        == 401
    )
    response = client.post(
        "/api/agent-board/projects/import/preview",
        headers=_auth(),
        files=files,
    )
    assert response.status_code == 200, response.text
    assert response.json()["project_name"] == "导入项目"


def test_failed_project_import_removes_sessions_and_restores_files(
    tmp_path: Path, monkeypatch
) -> None:
    client = _make_client(tmp_path)
    headers = _auth()
    engine = get_engine()
    store = get_agent_board_store()
    user_home = engine._ensure_user_home("u1")
    target = user_home / "imported-app"
    target.mkdir()
    (target / "app.txt").write_text("original", encoding="utf-8")
    prior_sessions = {s.id for s in engine.list_sessions(user_id="u1")}
    prior_projects = {p.id for p in store.list_for_user("u1")}

    def fail_link(**kwargs):
        raise RuntimeError("injected link failure")

    monkeypatch.setattr(store, "add_session", fail_link)
    with pytest.raises(RuntimeError, match="injected link failure"):
        client.post(
            "/api/agent-board/projects/import",
            headers=headers,
            files={"file": ("project.tar.gz", _build_archive(), "application/gzip")},
            data={"workspace_path": "/root/imported-app"},
        )
    assert {p.id for p in store.list_for_user("u1")} == prior_projects
    assert {s.id for s in engine.list_sessions(user_id="u1")} == prior_sessions
    assert (target / "app.txt").read_text(encoding="utf-8") == "original"
    assert list(target.iterdir()) == [target / "app.txt"]


@pytest.mark.asyncio
async def test_project_archive_routes_wait_for_threads_on_cancel(monkeypatch) -> None:
    import asyncio
    import threading
    from types import SimpleNamespace

    from starlette.datastructures import FormData, UploadFile

    for route in ("preview", "import"):
        entered = threading.Event()
        release = threading.Event()
        finished = threading.Event()
        loop = asyncio.get_running_loop()
        ready = asyncio.Event()

        def work(*args, **kwargs):
            entered.set()
            loop.call_soon_threadsafe(ready.set)
            assert release.wait(5)
            finished.set()
            return {}

        async def ensure_home(*args):
            return None

        async def form():
            return FormData()

        monkeypatch.setattr(
            agent_board,
            "get_engine",
            lambda: SimpleNamespace(ensure_user_home_async=ensure_home),
        )
        monkeypatch.setattr(agent_board, "get_agent_board_store", lambda: None)
        monkeypatch.setattr(agent_board, "preview_project_import", work)
        monkeypatch.setattr(agent_board, "import_project", work)
        upload = UploadFile(io.BytesIO(b"upload"))
        if route == "preview":
            call = agent_board.preview_import(upload, "u1")
        else:
            call = agent_board.do_import_project(
                upload, SimpleNamespace(form=form), SimpleNamespace(), "u1"
            )
        task = asyncio.create_task(call)
        try:
            await asyncio.wait_for(ready.wait(), 5)
            assert entered.is_set()
            task.cancel()
            await asyncio.sleep(0)
            assert not task.done()
            assert not upload.file.closed
        finally:
            release.set()
            with pytest.raises(asyncio.CancelledError):
                await task
        assert finished.is_set()
