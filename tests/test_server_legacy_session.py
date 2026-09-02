from __future__ import annotations

import contextlib
from types import SimpleNamespace
from pathlib import Path

import pytest
import socketio
from fastapi.testclient import TestClient

from blade_agent.host.sessions import LegacySessionLayoutError
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_engine, get_user_db
from blade_agent.server import socketio_handlers
from auth_test_utils import get_current_auth_harness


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


def test_get_session_messages_returns_410_for_legacy_session(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    session_id = "legacy-session"
    _ensure_user("u1")

    engine = get_engine()
    engine.session_manager.index.create(session_id, "legacy intent", user_id="u1")

    response = client.get(
        f"/api/sessions/{session_id}/messages",
        headers=_auth(),
    )

    assert response.status_code == 410
    assert response.json() == {
        "detail": "session uses a legacy layout and cannot be opened",
        "session_id": session_id,
    }


def test_get_session_messages_returns_404_for_missing_session(tmp_path: Path) -> None:
    client = _make_client(tmp_path)

    response = client.get(
        "/api/sessions/unknown_id/messages",
        headers=_auth(),
    )

    assert response.status_code == 404
    assert response.json() == {"detail": "Session not found"}


def test_file_routes_reject_legacy_session_with_410(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    session_id = "legacy-file-session"
    _ensure_user("u1")
    engine = get_engine()
    engine.session_manager.index.create(session_id, "legacy intent", user_id="u1")

    ls_response = client.get(f"/api/sessions/{session_id}/ls/.", headers=_auth())
    assert ls_response.status_code == 410
    assert ls_response.json()["session_id"] == session_id

    write_response = client.put(
        f"/api/sessions/{session_id}/files/foo.txt",
        headers=_auth(),
        json={"content": "nope"},
    )
    assert write_response.status_code == 410

    session_root = engine.session_manager.session_root(session_id)
    assert not (session_root / "workspace").exists()


class _LegacyChatEngine:
    def __init__(self) -> None:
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

    def _chat_operation(self, session_id: str):
        del session_id
        return contextlib.nullcontext()

    async def _chat(
        self,
        session_id: str,
        message: object,
        *,
        _operation_reserved: bool = False,
        **kwargs: object,
    ) -> None:
        assert _operation_reserved is True
        await self.chat(session_id, message, **kwargs)

    def take_pending_session_title(self, session_id: str) -> None:
        del session_id
        return None

    def take_pending_memory_extraction(self, session_id: str) -> None:
        del session_id
        return None

    async def finalize_pending_session_title(self, session_id: str, pending):
        del session_id, pending
        return None

    async def finalize_pending_memory_extraction(self, session_id: str, pending) -> None:
        del session_id, pending


@pytest.mark.asyncio
async def test_chat_send_emits_chat_error_for_legacy_session(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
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

    await sio.handlers["/"]["chat:send"](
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
            },
            None,
            "session01",
        ),
        (
            "chat:end",
            {"session_id": "session01", "status": "failed"},
            None,
            "session01",
        ),
    ]
