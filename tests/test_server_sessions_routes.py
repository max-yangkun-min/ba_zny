from __future__ import annotations

import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from blade_agent.server.routes import sessions as sessions_routes
from blade_agent.server.routes import sessions_helpers
from blade_agent.server.routes.sessions import (
    _get_readable_session,
    _probe_local_host_port,
    _resolve_import_target,
    _session_host_port_map,
    _session_to_dict,
)


class _FakeEngine:
    def __init__(self, session) -> None:
        self._session = session

    def get_session(self, session_id: str):
        if session_id != "session-1":
            return None
        return self._session


def test_get_readable_session_allows_owner() -> None:
    session = SimpleNamespace(id="session-1", user_id="user-1", shared=False)

    readable = _get_readable_session(_FakeEngine(session), "session-1", "user-1")

    assert readable is session


def test_get_readable_session_allows_shared_viewer() -> None:
    session = SimpleNamespace(id="session-1", user_id="user-1", shared=True)

    readable = _get_readable_session(_FakeEngine(session), "session-1", "user-2")

    assert readable is session


def test_get_readable_session_rejects_private_viewer() -> None:
    session = SimpleNamespace(id="session-1", user_id="user-1", shared=False)

    with pytest.raises(HTTPException, match="Access denied") as exc_info:
        _get_readable_session(_FakeEngine(session), "session-1", "user-2")

    assert exc_info.value.status_code == 403


def test_session_to_dict_hides_owner_user_id_from_shared_viewer() -> None:
    session = SimpleNamespace(
        id="session-1",
        intent="shared",
        status=SimpleNamespace(value="created"),
        created_at="2026-04-10T00:00:00Z",
        updated_at="2026-04-10T00:00:00Z",
        plan_summary=None,
        user_id="user-1",
        template_id="default",
        shared=True,
    )

    payload = _session_to_dict(session, "user-2")

    assert payload["viewer_role"] == "viewer"
    assert payload["user_id"] is None


# ---------------------------------------------------------------------------
# PR8 · ship-attack v2：bound_skill_id 在 API 序列化层的透传
# ---------------------------------------------------------------------------


def _make_session(**overrides) -> SimpleNamespace:
    """构造一个模拟 SessionInfo——覆盖 v1 primary_skill_id 和 v2 bound_skill_id
    两个字段的默认值，供 _session_to_dict 序列化使用。"""
    defaults = dict(
        id="session-1",
        intent="demo",
        status=SimpleNamespace(value="created"),
        created_at="2026-04-10T00:00:00Z",
        updated_at="2026-04-10T00:00:00Z",
        plan_summary=None,
        user_id="user-1",
        template_id="ship_attack",
        shared=False,
        primary_skill_id=None,
        bound_skill_id=None,
    )
    defaults.update(overrides)
    return SimpleNamespace(**defaults)


def test_session_to_dict_exposes_bound_skill_id_when_set() -> None:
    session = _make_session(bound_skill_id="demo/skill")

    payload = _session_to_dict(session, "user-1")

    assert payload["bound_skill_id"] == "demo/skill"
    assert payload["primary_skill_id"] is None


def test_session_to_dict_defaults_bound_skill_id_to_none() -> None:
    session = _make_session()

    payload = _session_to_dict(session, "user-1")

    assert "bound_skill_id" in payload
    assert payload["bound_skill_id"] is None


def test_session_to_dict_includes_enable_thinking(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from blade_agent.host.sessions.manager import SessionConfig

    session = _make_session()
    fake_engine = SimpleNamespace(
        session_manager=SimpleNamespace(
            get_session_config=lambda session_id: SessionConfig(enable_thinking=False),
        ),
    )
    monkeypatch.setattr(sessions_helpers, "get_engine", lambda: fake_engine)

    payload = _session_to_dict(session, "user-1")

    assert payload["enable_thinking"] is False


def test_session_to_dict_ignores_missing_engine(monkeypatch: pytest.MonkeyPatch) -> None:
    session = _make_session()
    monkeypatch.setattr(
        sessions_helpers,
        "get_engine",
        lambda: (_ for _ in ()).throw(AssertionError("engine not initialized")),
    )

    payload = _session_to_dict(session, "user-1")

    assert payload["enable_thinking"] is None


def test_session_to_dict_bound_skill_id_visible_to_shared_viewer() -> None:
    """shared session 被第三方查看时，bound_skill_id 仍应返回（它不是敏感信息，
    与 primary_skill_id 的可见性保持一致）。"""
    session = _make_session(shared=True, bound_skill_id="demo/skill")

    payload = _session_to_dict(session, "user-2")

    assert payload["viewer_role"] == "viewer"
    assert payload["bound_skill_id"] == "demo/skill"



def test_session_host_port_map_reads_from_port_pool(monkeypatch: pytest.MonkeyPatch) -> None:
    from blade_agent.services.sandbox_port_pool import PortBinding

    class StubPortPool:
        def list_by_session(self, _session_id: str) -> list[PortBinding]:
            return [
                PortBinding(host_port=21000, container_port=21000),
                PortBinding(host_port=21001, container_port=21001),
            ]

    monkeypatch.setattr(sessions_routes, "get_sandbox_port_pool", lambda: StubPortPool())

    assert _session_host_port_map("session-1") == {21000: 21000, 21001: 21001}


def test_session_host_port_map_includes_shared_user_ports(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class StubPortPool:
        def list_by_session(self, _session_id: str) -> list[object]:
            return []

    class StubSessionManager:
        def read_sandbox_ports(self, _session_id: str) -> list[dict[str, int]]:
            return [
                {"host_port": 21000, "container_port": 21000},
                {"host_port": 21001, "container_port": 21001},
            ]

    engine = SimpleNamespace(session_manager=StubSessionManager())
    monkeypatch.setattr(sessions_routes, "get_sandbox_port_pool", lambda: StubPortPool())
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)

    assert _session_host_port_map("session-1") == {21000: 21000, 21001: 21001}


def test_register_session_preview_persists_allowed_port(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    writes: list[tuple[str, str]] = []
    session = SimpleNamespace(id="session-1", user_id="user-1", shared=False)
    engine = _FakeEngine(session)
    engine.session_manager = SimpleNamespace(
        write_preview_url=lambda session_id, url: writes.append((session_id, url))
    )
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(sessions_routes, "_session_host_ports", lambda _session_id: {21000})

    result = sessions_routes.register_session_preview(
        "session-1",
        sessions_routes.RegisterSessionPreviewRequest(
            url="http://attacker.example:21000/app?view=compact"
        ),
        "user-1",
    )

    expected_url = "http://{HOST}:21000/app?view=compact"
    assert result == {"preview_url": expected_url}
    assert writes == [("session-1", expected_url)]


def test_register_session_preview_normalizes_https_to_local_http(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    writes: list[tuple[str, str]] = []
    session = SimpleNamespace(id="session-1", user_id="user-1", shared=False)
    engine = _FakeEngine(session)
    engine.session_manager = SimpleNamespace(
        write_preview_url=lambda session_id, url: writes.append((session_id, url))
    )
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(sessions_routes, "_session_host_ports", lambda _session_id: {21000})

    result = sessions_routes.register_session_preview(
        "session-1",
        sessions_routes.RegisterSessionPreviewRequest(
            url="https://blade.example:21000/app?view=compact"
        ),
        "user-1",
    )

    expected_url = "http://{HOST}:21000/app?view=compact"
    assert result == {"preview_url": expected_url}
    assert writes == [("session-1", expected_url)]


@pytest.mark.parametrize(
    "preview_url",
    [
        "http://user:password@localhost:21000/app",
        "http://localhost:21000/app#secret",
    ],
)
def test_register_session_preview_rejects_unsafe_url_parts(
    monkeypatch: pytest.MonkeyPatch,
    preview_url: str,
) -> None:
    session = SimpleNamespace(id="session-1", user_id="user-1", shared=False)
    engine = _FakeEngine(session)
    engine.session_manager = SimpleNamespace(write_preview_url=lambda *_args: None)
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(sessions_routes, "_session_host_ports", lambda _session_id: {21000})

    with pytest.raises(HTTPException) as exc_info:
        sessions_routes.register_session_preview(
            "session-1",
            sessions_routes.RegisterSessionPreviewRequest(url=preview_url),
            "user-1",
        )

    assert exc_info.value.status_code == 400


def test_register_session_preview_rejects_unassigned_port(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session = SimpleNamespace(id="session-1", user_id="user-1", shared=False)
    engine = _FakeEngine(session)
    engine.session_manager = SimpleNamespace(write_preview_url=lambda *_args: None)
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(sessions_routes, "_session_host_ports", lambda _session_id: {21000})

    with pytest.raises(HTTPException) as exc_info:
        sessions_routes.register_session_preview(
            "session-1",
            sessions_routes.RegisterSessionPreviewRequest(url="http://localhost:21001"),
            "user-1",
        )

    assert exc_info.value.status_code == 403


def test_probe_local_host_port_falls_back_to_get_when_head_is_not_supported() -> None:
    class GetOnlyHandler(BaseHTTPRequestHandler):
        def do_HEAD(self) -> None:
            self.send_response(405)
            self.end_headers()

        def do_GET(self) -> None:
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"ok")

        def log_message(self, *_args: object) -> None:
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), GetOnlyHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        assert _probe_local_host_port(server.server_port)
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def test_session_to_dict_v1_primary_and_v2_bound_coexist() -> None:
    """v1 老 session 可能同时有 primary_skill_id（创建时绑定）；v2 新 session
    通过延后绑定路径写 bound_skill_id。序列化层应该两个字段独立透传，不做
    互斥覆盖。"""
    session = _make_session(
        template_id="default",
        primary_skill_id="legacy/skill",
        bound_skill_id=None,
    )

    payload = _session_to_dict(session, "user-1")

    assert payload["primary_skill_id"] == "legacy/skill"
    assert payload["bound_skill_id"] is None


def test_resolve_import_target_accepts_path_inside_session_root(tmp_path: Path) -> None:
    session_root = (tmp_path / "session-root").resolve()
    session_root.mkdir(parents=True)

    target = _resolve_import_target(session_root, "workspace/note.txt")

    assert target == (session_root / "workspace/note.txt").resolve()


def test_resolve_import_target_rejects_parent_traversal(tmp_path: Path) -> None:
    session_root = (tmp_path / "session-root").resolve()
    session_root.mkdir(parents=True)

    with pytest.raises(HTTPException, match="zip 包含非法路径") as exc_info:
        _resolve_import_target(session_root, "../../outside.txt")

    assert exc_info.value.status_code == 400


def test_resolve_import_target_rejects_absolute_path(tmp_path: Path) -> None:
    session_root = (tmp_path / "session-root").resolve()
    session_root.mkdir(parents=True)

    with pytest.raises(HTTPException, match="zip 包含非法路径") as exc_info:
        _resolve_import_target(session_root, "/tmp/outside.txt")

    assert exc_info.value.status_code == 400
