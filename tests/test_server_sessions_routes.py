from __future__ import annotations

import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy.exc import IntegrityError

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
        workspace_path=r"C:\Users\Alice\Clients\Acquisition",
        template_id="default",
        shared=True,
    )

    payload = _session_to_dict(session, "user-2")

    assert payload["viewer_role"] == "viewer"
    assert payload["user_id"] is None
    assert payload["workspace_path"] is None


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


def test_session_to_dict_ignores_missing_engine(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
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


def test_session_host_port_map_includes_shared_user_ports(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class StubSessionManager:
        def read_sandbox_ports(self, _session_id: str) -> list[dict[str, int]]:
            return [
                {"host_port": 21000, "container_port": 21000},
                {"host_port": 21001, "container_port": 21001},
            ]

    engine = SimpleNamespace(session_manager=StubSessionManager())
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)

    assert _session_host_port_map("session-1") == {21000: 21000, 21001: 21001}


@pytest.mark.asyncio
async def test_sandbox_listening_ports_parses_proc_tcp_ipv4_and_ipv6(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    output = """\
  sl  local_address rem_address   st tx_queue
   0: 00000000:5208 00000000:0000 0A 00000000:00000000
   1: 0100007F:520A 0100007F:1F90 01 00000000:00000000
  sl  local_address rem_address   st tx_queue
   0: 00000000000000000000000000000000:5209 00000000000000000000000000000000:0000 0A 00000000:00000000
"""

    commands: list[str] = []

    class Runtime:
        async def run_command(self, command: str, **_kwargs):
            commands.append(command)
            return SimpleNamespace(output=output, exit_code=0, timed_out=False)

    engine = SimpleNamespace(
        _execution_runtime=SimpleNamespace(
            runtime_for_session=lambda _session_id: Runtime()
        )
    )
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)

    assert await sessions_routes._sandbox_listening_ports("session-1") == {
        21000,
        21001,
    }
    assert commands == [
        "cat /proc/net/tcp && (test ! -e /proc/net/tcp6 || cat /proc/net/tcp6)"
    ]


@pytest.mark.asyncio
async def test_sandbox_listening_ports_fails_closed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class Runtime:
        async def run_command(self, *_args, **_kwargs):
            return SimpleNamespace(output="", exit_code=1, timed_out=False)

    engine = SimpleNamespace(
        _execution_runtime=SimpleNamespace(
            runtime_for_session=lambda _session_id: Runtime()
        )
    )
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)

    with pytest.raises(HTTPException) as exc_info:
        await sessions_routes._sandbox_listening_ports("session-1")

    assert exc_info.value.status_code == 503


@pytest.mark.asyncio
async def test_list_session_ports_allocates_block_before_sandbox_probe(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[str] = []
    session = SimpleNamespace(user_id="user-1")

    monkeypatch.setattr(
        sessions_routes,
        "_require_app_dev_owner",
        lambda _session_id, _user_id: session,
    )

    def ensure(_session_id: str, _runtime_user_id: str):
        calls.append("ensure")
        return []

    async def listening(_session_id: str) -> set[int]:
        calls.append("probe")
        return set()

    def payload(
        _session_id: str,
        _runtime_user_id: str,
        _listening_ports: set[int],
    ) -> list[object]:
        calls.append("payload")
        return []

    monkeypatch.setattr(sessions_routes, "_ensure_session_port_bindings", ensure)
    monkeypatch.setattr(sessions_routes, "_sandbox_listening_ports", listening)
    monkeypatch.setattr(sessions_routes, "_session_port_payload", payload)

    assert await sessions_routes.list_session_ports("session-1", "user-1") == []
    assert calls == ["ensure", "probe", "payload"]


@pytest.mark.asyncio
async def test_register_session_preview_persists_allowed_port(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    writes: list[tuple[str, str]] = []
    session = SimpleNamespace(
        id="session-1",
        user_id="user-1",
        shared=False,
        solution_id="general_chat",
    )
    engine = _FakeEngine(session)
    engine.session_manager = SimpleNamespace(
        write_preview_url=lambda session_id, url: writes.append((session_id, url))
    )
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(
        sessions_routes, "_session_host_ports", lambda _session_id: {21000}
    )

    result = await sessions_routes.register_session_preview(
        "session-1",
        sessions_routes.RegisterSessionPreviewRequest(
            url="http://attacker.example:21000/app?view=compact"
        ),
        "user-1",
    )

    expected_url = "http://{HOST}:21000/app?view=compact"
    assert result == {"preview_url": expected_url}
    assert writes == [("session-1", expected_url)]


@pytest.mark.asyncio
async def test_register_session_preview_normalizes_https_to_local_http(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    writes: list[tuple[str, str]] = []
    session = SimpleNamespace(
        id="session-1",
        user_id="user-1",
        shared=False,
        solution_id="general_chat",
    )
    engine = _FakeEngine(session)
    engine.session_manager = SimpleNamespace(
        write_preview_url=lambda session_id, url: writes.append((session_id, url))
    )
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(
        sessions_routes, "_session_host_ports", lambda _session_id: {21000}
    )

    result = await sessions_routes.register_session_preview(
        "session-1",
        sessions_routes.RegisterSessionPreviewRequest(
            url="https://blade.example:21000/app?view=compact#/dashboard"
        ),
        "user-1",
    )

    expected_url = "http://{HOST}:21000/app?view=compact#/dashboard"
    assert result == {"preview_url": expected_url}
    assert writes == [("session-1", expected_url)]


@pytest.mark.parametrize(
    "preview_url",
    [
        "http://user:password@localhost:21000/app",
    ],
)
@pytest.mark.asyncio
async def test_register_session_preview_rejects_unsafe_url_parts(
    monkeypatch: pytest.MonkeyPatch,
    preview_url: str,
) -> None:
    session = SimpleNamespace(
        id="session-1",
        user_id="user-1",
        shared=False,
        solution_id="general_chat",
    )
    engine = _FakeEngine(session)
    engine.session_manager = SimpleNamespace(write_preview_url=lambda *_args: None)
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(
        sessions_routes, "_session_host_ports", lambda _session_id: {21000}
    )

    with pytest.raises(HTTPException) as exc_info:
        await sessions_routes.register_session_preview(
            "session-1",
            sessions_routes.RegisterSessionPreviewRequest(url=preview_url),
            "user-1",
        )

    assert exc_info.value.status_code == 400


@pytest.mark.asyncio
async def test_register_session_preview_rejects_unassigned_port(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session = SimpleNamespace(
        id="session-1",
        user_id="user-1",
        shared=False,
        solution_id="general_chat",
    )
    engine = _FakeEngine(session)
    engine.session_manager = SimpleNamespace(write_preview_url=lambda *_args: None)
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(
        sessions_routes, "_session_host_ports", lambda _session_id: {21000}
    )

    with pytest.raises(HTTPException) as exc_info:
        await sessions_routes.register_session_preview(
            "session-1",
            sessions_routes.RegisterSessionPreviewRequest(url="http://localhost:21001"),
            "user-1",
        )

    assert exc_info.value.status_code == 403


@pytest.mark.asyncio
async def test_register_app_dev_preview_uses_current_service_lease(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session = SimpleNamespace(
        id="session-1",
        user_id="user-1",
        shared=False,
        solution_id="app-dev",
    )
    engine = _FakeEngine(session)
    captured: dict[str, object] = {}

    class Store:
        def register_port_preview(self, **kwargs):
            captured.update(kwargs)
            return SimpleNamespace(host_port=21000, preview_path="/app?view=compact")

    async def listening(_session_id: str) -> set[int]:
        return {21000}

    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(
        sessions_routes, "_session_host_ports", lambda _session_id: {21000}
    )
    monkeypatch.setattr(sessions_routes, "_sandbox_listening_ports", listening)
    monkeypatch.setattr(
        sessions_routes,
        "_app_dev_port_scope",
        lambda _session_id: ("project", "7"),
    )
    monkeypatch.setattr(sessions_routes, "get_agent_board_store", Store)
    monkeypatch.setattr(sessions_routes, "get_host_id", lambda: "host-1")

    result = await sessions_routes.register_session_preview(
        "session-1",
        sessions_routes.RegisterSessionPreviewRequest(
            url="http://example.test:21000/app?view=compact"
        ),
        "user-1",
    )

    assert result == {"preview_url": "http://{HOST}:21000/app?view=compact"}
    assert captured == {
        "host_id": "host-1",
        "scope_kind": "project",
        "scope_id": "7",
        "runtime_user_id": "user-1",
        "host_port": 21000,
        "preview_path": "/app?view=compact",
    }


@pytest.mark.asyncio
async def test_acquire_app_dev_port_returns_service_environment_variable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session = SimpleNamespace(
        id="session-1",
        user_id="user-1",
        shared=False,
        solution_id="app-dev",
    )
    engine = _FakeEngine(session)

    class RuntimeIndex:
        def get(self, _session_id: str):
            return SimpleNamespace(runtime_type="sandbox")

    class Pool:
        def list_user_block(self, _user_id: str):
            return [SimpleNamespace(host_port=21000)]

    class Store:
        def acquire_port_lease(self, **_kwargs):
            return (
                SimpleNamespace(service_name="web-ui", host_port=21000),
                False,
            )

    async def listening(_session_id: str) -> set[int]:
        return set()

    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(sessions_routes, "get_session_runtime_index", RuntimeIndex)
    monkeypatch.setattr(sessions_routes, "get_sandbox_port_pool", Pool)
    monkeypatch.setattr(sessions_routes, "get_agent_board_store", Store)
    monkeypatch.setattr(sessions_routes, "_sandbox_listening_ports", listening)
    monkeypatch.setattr(
        sessions_routes,
        "_app_dev_port_scope",
        lambda _session_id: ("session", "session-1"),
    )
    monkeypatch.setattr(sessions_routes, "get_host_id", lambda: "host-1")
    monkeypatch.setattr(
        sessions_routes,
        "get_session_access_host_store",
        lambda: SimpleNamespace(get=lambda _session_id: None),
    )

    result = await sessions_routes.acquire_session_port(
        "session-1",
        sessions_routes.AcquireSessionPortRequest(service="web-ui"),
        "user-1",
    )

    assert result["port"] == 21000
    assert result["env_var"] == "BLADE_WEB_UI_PORT"
    assert result["reused"] is False


def test_port_acquire_removes_new_draft_lease_if_session_was_deleted(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session = SimpleNamespace(id="session-1", user_id="user-1")

    class Engine:
        checks = 0

        def get_session(self, _session_id: str):
            self.checks += 1
            return session if self.checks == 1 else None

    class Pool:
        def list_user_block(self, _user_id: str):
            return [SimpleNamespace(host_port=21000)]

    deleted: list[str] = []

    class Store:
        def acquire_port_lease(self, **_kwargs):
            return SimpleNamespace(host_port=21000), False

        def delete_session_port_leases(self, **kwargs):
            deleted.append(str(kwargs["session_id"]))

    monkeypatch.setattr(sessions_routes, "get_engine", Engine)
    monkeypatch.setattr(sessions_routes, "get_sandbox_port_pool", Pool)
    monkeypatch.setattr(sessions_routes, "get_agent_board_store", Store)
    monkeypatch.setattr(
        sessions_routes,
        "_app_dev_port_scope",
        lambda _session_id: ("session", "session-1"),
    )
    monkeypatch.setattr(sessions_routes, "get_host_id", lambda: "host-1")

    with pytest.raises(HTTPException) as exc_info:
        sessions_routes._acquire_session_port_sync(
            "session-1",
            "user-1",
            "frontend",
            set(),
        )

    assert exc_info.value.status_code == 404
    assert deleted == ["session-1"]


def test_port_acquire_moves_new_lease_if_draft_became_project(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session = SimpleNamespace(id="session-1", user_id="user-1")
    engine = _FakeEngine(session)

    class Pool:
        def list_user_block(self, _user_id: str):
            return [SimpleNamespace(host_port=21000)]

    transferred: list[tuple[str, int]] = []

    class Store:
        def acquire_port_lease(self, **_kwargs):
            return SimpleNamespace(host_port=21000), False

        def transfer_session_port_leases_to_project(self, **kwargs):
            transferred.append((str(kwargs["session_id"]), int(kwargs["project_id"])))

    scopes = iter([("session", "session-1"), ("project", "7")])
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(sessions_routes, "get_sandbox_port_pool", Pool)
    monkeypatch.setattr(sessions_routes, "get_agent_board_store", Store)
    monkeypatch.setattr(
        sessions_routes,
        "_app_dev_port_scope",
        lambda _session_id: next(scopes),
    )
    monkeypatch.setattr(sessions_routes, "get_host_id", lambda: "host-1")

    lease, reused = sessions_routes._acquire_session_port_sync(
        "session-1",
        "user-1",
        "frontend",
        set(),
    )

    assert lease.host_port == 21000
    assert reused is False
    assert transferred == [("session-1", 7)]


def test_port_acquire_removes_draft_lease_if_project_service_conflicts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session = SimpleNamespace(id="session-1", user_id="user-1")
    engine = _FakeEngine(session)

    class Pool:
        def list_user_block(self, _user_id: str):
            return [SimpleNamespace(host_port=21000)]

    deleted: list[str] = []

    class Store:
        def acquire_port_lease(self, **_kwargs):
            return SimpleNamespace(host_port=21000), False

        def transfer_session_port_leases_to_project(self, **_kwargs):
            raise IntegrityError(None, None, Exception("duplicate service"))

        def delete_session_port_leases(self, **kwargs):
            deleted.append(str(kwargs["session_id"]))

    scopes = iter([("session", "session-1"), ("project", "7")])
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(sessions_routes, "get_sandbox_port_pool", Pool)
    monkeypatch.setattr(sessions_routes, "get_agent_board_store", Store)
    monkeypatch.setattr(
        sessions_routes,
        "_app_dev_port_scope",
        lambda _session_id: next(scopes),
    )
    monkeypatch.setattr(sessions_routes, "get_host_id", lambda: "host-1")

    with pytest.raises(HTTPException) as exc_info:
        sessions_routes._acquire_session_port_sync(
            "session-1",
            "user-1",
            "frontend",
            set(),
        )

    assert exc_info.value.status_code == 409
    assert deleted == ["session-1"]


@pytest.mark.parametrize(
    ("reused", "expected_deleted"),
    [(False, [23]), (True, [])],
)
def test_port_acquire_rejects_project_lease_if_attachment_rolls_back(
    monkeypatch: pytest.MonkeyPatch,
    reused: bool,
    expected_deleted: list[int],
) -> None:
    session = SimpleNamespace(id="session-1", user_id="user-1")
    engine = _FakeEngine(session)

    class Pool:
        def list_user_block(self, _user_id: str):
            return [SimpleNamespace(host_port=21000)]

    deleted: list[int] = []

    class Store:
        def acquire_port_lease(self, **_kwargs):
            return SimpleNamespace(id=23, host_port=21000), reused

        def delete_port_lease(self, **kwargs):
            deleted.append(int(kwargs["lease_id"]))

    scopes = iter([("project", "7"), ("session", "session-1")])
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(sessions_routes, "get_sandbox_port_pool", Pool)
    monkeypatch.setattr(sessions_routes, "get_agent_board_store", Store)
    monkeypatch.setattr(
        sessions_routes,
        "_app_dev_port_scope",
        lambda _session_id: next(scopes),
    )
    monkeypatch.setattr(sessions_routes, "get_host_id", lambda: "host-1")

    with pytest.raises(HTTPException) as exc_info:
        sessions_routes._acquire_session_port_sync(
            "session-1",
            "user-1",
            "frontend",
            set(),
        )

    assert exc_info.value.status_code == 409
    assert deleted == expected_deleted


def test_app_dev_port_acquire_rejects_daemon_runtime(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session = SimpleNamespace(
        id="session-1",
        user_id="user-1",
        shared=False,
        solution_id="app-dev",
    )
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: _FakeEngine(session))
    monkeypatch.setattr(
        sessions_routes,
        "get_session_runtime_index",
        lambda: SimpleNamespace(
            get=lambda _session_id: SimpleNamespace(runtime_type="daemon")
        ),
    )

    with pytest.raises(HTTPException) as exc_info:
        sessions_routes._require_app_dev_owner("session-1", "user-1")

    assert exc_info.value.status_code == 409


def test_shared_non_app_dev_session_cannot_proxy_owner_port(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session = SimpleNamespace(
        id="session-1",
        user_id="user-1",
        shared=True,
        solution_id="general_chat",
    )
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: _FakeEngine(session))

    with pytest.raises(HTTPException) as exc_info:
        sessions_routes._proxy_session_preview(
            "session-1",
            21000,
            "",
            None,
            "user-2",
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
