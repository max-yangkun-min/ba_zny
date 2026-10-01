from __future__ import annotations

from types import SimpleNamespace
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import pytest
import socketio
from fastapi.testclient import TestClient

from blade_agent.host.sessions import LegacySessionLayoutError
from blade_agent.host._engine_runtime import EngineRuntimeMixin
from blade_agent.host.runner_port import RunState
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_engine, get_user_db
from blade_agent.server import socketio_handlers
from auth_test_utils import get_current_auth_harness


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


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


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    app = create_app(workspace=workspace, skills_path=skills)
    return TestClient(app)


def test_file_routes_are_removed_from_python_after_go_cutover(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    session_id = "legacy-file-session"
    _ensure_user("u1")
    engine = get_engine()
    engine.session_manager.index.create(session_id, "legacy intent", user_id="u1")

    ls_response = client.get(f"/api/sessions/{session_id}/ls/.", headers=_auth())
    assert ls_response.status_code == 404

    write_response = client.put(
        f"/api/sessions/{session_id}/files/foo.txt",
        headers=_auth(),
        json={"content": "nope"},
    )
    assert write_response.status_code == 404

    session_root = engine.session_manager.session_root(session_id)
    assert not (session_root / "workspace").exists()


class _LegacyChatEngine:
    has_running_chat = EngineRuntimeMixin.has_running_chat

    def __init__(self) -> None:
        # chat:send 的排队判定会读会话状态（是否在等待回答），最小假引擎也要有这个契约。
        self.session_manager = SimpleNamespace(index=SimpleNamespace(
            get=lambda _sid: None, update_status=Mock(),
        ))
        self.runner = SimpleNamespace(state=AsyncMock(
            return_value=RunState("session01", status="waiting_for_input"),
        ))
        self.stop = AsyncMock()
        self._session = SimpleNamespace(
            user_id="user-1",
            shared=False,
            status=SimpleNamespace(value="waiting_for_input"),
            intent="intent",
            solution_id="default",
            template_id=None,
        )

    def get_session(self, session_id: str) -> SimpleNamespace | None:
        if session_id != "session01":
            return None
        return self._session

    async def ensure_user_home_async(self, _user_id: str) -> None:
        return None

    def get_mode(self, session_id: str) -> str:
        assert session_id == "session01"
        return "planning"

    def display_name_for_tool(self, runtime_name: str) -> str:
        return runtime_name

    async def chat(
        self,
        session_id: str,
        message: object,
        *,
        askuser_answer: dict[str, object] | None = None,
        event_handler=None,
        model_override: str | None = None,
        registry_token: str | None = None,
        headless: bool = False,
        output_schema: dict | None = None,
        **_kb_kwargs: object,
    ) -> None:
        del message, askuser_answer, event_handler, model_override, registry_token, headless, output_schema
        raise LegacySessionLayoutError(session_id)

    async def _chat(self, session_id: str, message: object, **kwargs: object) -> None:
        await self.chat(session_id, message, **kwargs)


@pytest.mark.asyncio
async def test_chat_send_emits_chat_error_for_legacy_session(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    _make_client(tmp_path)
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)

    engine = _LegacyChatEngine()
    background_sessions: dict[str, object] = {}
    emitted: list[tuple[str, dict[str, object], str | None, str | None]] = []

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )

    async def fake_get_session(sid: str) -> dict[str, str]:
        assert sid == "sid-1"
        return {"user_id": "user-1"}

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
    ) -> None:
        emitted.append((event, data, to, room))

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    reply = await sio.handlers["/"]["chat:send"](
        "sid-1",
        {"session_id": "session01", "message": "hello"},
    )

    task = background_sessions["session01"]
    await task

    assert emitted == [
        (
            "chat:error",
            {
                "message": "session uses a legacy layout and cannot be opened",
                "session_id": "session01",
                "code": "legacy_session_layout",
                "chat_run_id": reply["chat_run_id"],
            },
            None,
            "session01",
        ),
    ]
    engine.runner.state.assert_awaited_once_with("session01")
    engine.session_manager.index.update_status.assert_not_called()
    engine.stop.assert_not_called()
    assert background_sessions == {}
