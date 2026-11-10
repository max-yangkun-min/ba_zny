from __future__ import annotations

import io
import json
import threading
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

import pytest
import yaml
from fastapi import BackgroundTasks, HTTPException, Request

from blade_agent.host.sandbox.listener_probe import PortListener
from blade_agent.host.sessions.compaction import CompactionSkipped
from blade_agent.server.routes import sessions as sessions_routes
from blade_agent.server.routes import solution_name as solution_name_routes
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


class _PortLeaseStoreBase:
    """端口路由每次都会调的观测同步与空闲回收，用例只覆盖自己关心的方法。"""

    def sync_port_observations(self, **_kwargs) -> None:
        return None

    def reclaim_idle_port_leases(self, **_kwargs) -> list:
        return []

    def list_for_user(self, *_args, **_kwargs) -> list:
        return []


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

        shared=True,
    )

    payload = _session_to_dict(session, "user-2")

    assert payload["viewer_role"] == "viewer"
    assert payload["user_id"] is None
    assert payload["workspace_path"] is None


def _make_session(**overrides) -> SimpleNamespace:
    """构造 API 序列化使用的模拟 SessionInfo。"""
    defaults = dict(
        id="session-1",
        intent="demo",
        status=SimpleNamespace(value="created"),
        created_at="2026-04-10T00:00:00Z",
        updated_at="2026-04-10T00:00:00Z",
        plan_summary=None,
        user_id="user-1",

        shared=False,
    )
    defaults.update(overrides)
    return SimpleNamespace(**defaults)


@pytest.mark.asyncio
async def test_solution_publish_uses_package_name_as_archive_root(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    solution_dir = tmp_path / "solution_name"
    solution_dir.mkdir()
    (solution_dir / "solution.yaml").write_text(
        "\n".join(
            [
                'id: "expense-review-draft"',
                'name: "费用审查"',
                'description: "审查费用申请"',
            ]
        ),
        encoding="utf-8",
    )
    uploaded: dict[str, object] = {}

    async def _upload(url: str, **kwargs: object) -> dict[str, str]:
        uploaded.update(url=url, **kwargs)
        return {"message": "ok"}

    monkeypatch.setattr(
        solution_name_routes,
        "normalized_registry_url",
        lambda: "https://hub",
    )
    monkeypatch.setattr(solution_name_routes, "registry_enabled", lambda _url: True)
    monkeypatch.setattr(
        solution_name_routes,
        "_resolve_session_solution_name",
        lambda _session_id, _user_id: (object(), solution_dir),
    )
    monkeypatch.setattr(
        solution_name_routes,
        "build_registry_auth_headers",
        lambda _user: {},
    )
    monkeypatch.setattr(solution_name_routes, "upload_zip_to_registry", _upload)

    result = await solution_name_routes.solution_publish(
        "session-1",
        solution_name_routes.SolutionPublishRequest(
            org="acme",
            name="expense-review",
        ),
        SimpleNamespace(user_id="user-1"),
    )

    assert result["solution_id"] == "acme/expense-review"
    with zipfile.ZipFile(io.BytesIO(uploaded["payload"])) as archive:
        assert archive.namelist() == ["expense-review/solution.yaml"]
        manifest = archive.read("expense-review/solution.yaml").decode()
    assert yaml.safe_load(manifest)["id"] == "acme/expense-review"


def test_solution_package_uses_package_name_for_canonical_hub_id(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    solution_dir = tmp_path / "solution_name"
    solution_dir.mkdir()
    (solution_dir / "solution.yaml").write_text(
        'id: "acme/expense-review"\nname: "费用审查"\n',
        encoding="utf-8",
    )
    archive_roots: list[str] = []
    monkeypatch.setattr(
        solution_name_routes,
        "_resolve_session_solution_name",
        lambda _session_id, _user_id: (object(), solution_dir),
    )
    monkeypatch.setattr(
        solution_name_routes,
        "_build_solution_zip_bytes",
        lambda _solution_dir, archive_root: (
            archive_roots.append(archive_root) or b"zip"
        ),
    )

    solution_name_routes.solution_package("session-1", "user-1")

    assert archive_roots == ["expense-review"]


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


def _probe_runtime(monkeypatch: pytest.MonkeyPatch, output: str) -> list[str]:
    commands: list[str] = []

    class Runtime:
        def __init__(self):
            self.sandbox = SimpleNamespace(provider=self)

        async def probe_existing_container(self, command: str, **_kwargs):
            commands.append(command)
            return "running", SimpleNamespace(output=output, exit_code=0, timed_out=False)

    engine = SimpleNamespace(
        _execution_runtime=SimpleNamespace(
            runtime_for_session=lambda _session_id: Runtime()
        )
    )
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    return commands


@pytest.mark.asyncio
async def test_sandbox_listeners_report_port_owners(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    output = json.dumps(
        {
            "listeners": [
                {
                    "port": 21000,
                    "pid": 12,
                    "argv": ["node", "vite", "dev"],
                    "cwd": "/root/projects/shop",
                },
                {"port": 21001, "pid": 0, "argv": [], "cwd": ""},
            ]
        }
    )
    commands = _probe_runtime(monkeypatch, output)

    listeners = await sessions_routes._sandbox_listeners("session-1")

    assert [item.port for item in listeners] == [21000, 21001]
    assert listeners[0].command == "node vite dev"
    assert listeners[0].cwd == "/root/projects/shop"
    assert commands[0] == sessions_routes.LISTENER_PROBE_COMMAND


@pytest.mark.asyncio
async def test_sandbox_listeners_report_an_empty_sandbox(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _probe_runtime(monkeypatch, json.dumps({"listeners": []}))

    assert await sessions_routes._sandbox_listeners("session-1") == ()


@pytest.mark.asyncio
async def test_sandbox_listeners_fail_closed_on_unreadable_output(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """读不出来必须报错，当成"没人监听"会让运行中的服务被判定为已停止。"""
    _probe_runtime(monkeypatch, "bash: python3: command not found")

    with pytest.raises(HTTPException) as exc_info:
        await sessions_routes._sandbox_listeners("session-1")

    assert exc_info.value.status_code == 503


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
        await sessions_routes._sandbox_listeners("session-1")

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

    def sync(_session_id: str, _runtime_user_id: str, _listeners) -> None:
        calls.append("sync")

    monkeypatch.setattr(sessions_routes, "_ensure_session_port_bindings", ensure)
    monkeypatch.setattr(sessions_routes, "_sandbox_listeners", listening)
    monkeypatch.setattr(sessions_routes, "_sync_port_observations", sync)
    monkeypatch.setattr(sessions_routes, "_session_port_payload", payload)

    assert await sessions_routes.list_session_ports("session-1", "user-1") == []
    assert calls == ["ensure", "probe", "sync", "payload"]


def test_session_port_payload_marks_actual_gateway_url(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    binding = SimpleNamespace(host_port=21000)
    lease = SimpleNamespace(
        host_port=21000,
        scope_kind="session",
        scope_id="session-1",
        preview_path="/docs",
        last_command="node vite dev",
    )
    monkeypatch.setattr(sessions_routes, "_app_dev_port_scope", lambda _sid: ("session", "session-1"))
    monkeypatch.setattr(sessions_routes, "get_sandbox_port_pool", lambda: SimpleNamespace(list_user_block=lambda _uid: [binding]))
    monkeypatch.setattr(sessions_routes, "get_agent_board_store", lambda: SimpleNamespace(list_port_leases=lambda **_kwargs: [lease]))
    monkeypatch.setenv("BLADE_APP_DOMAIN", "app.example.com")

    domain = sessions_routes._session_port_payload("session-1", "user-1", {21000})["ports"][0]
    assert domain["access_url"] == "http://21000-session-1-test.app.example.com/docs"
    assert domain["via_gateway"] is True

    monkeypatch.delenv("BLADE_APP_DOMAIN")
    local = sessions_routes._session_port_payload("session-1", "user-1", {21000})["ports"][0]
    assert local["via_gateway"] is False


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

    class Store(_PortLeaseStoreBase):
        def register_port_preview(self, **kwargs):
            captured.update(kwargs)
            return SimpleNamespace(host_port=21000, preview_path="/app?view=compact")

    async def listening(_session_id: str):
        return (PortListener(port=21000, pid=7, command="node vite", cwd="/root/app"),)

    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(
        sessions_routes, "_session_host_ports", lambda _session_id: {21000}
    )
    monkeypatch.setattr(sessions_routes, "_sandbox_listeners", listening)
    monkeypatch.setattr(sessions_routes, "_sync_port_observations", lambda *_args: None)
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
async def test_register_app_dev_preview_accepts_domain_access_url(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """配了对外域名时,blade ui 传进来的是 acquire 的域名 access_url;端口在子域标签里
    (URL 自己的 :81 是 nginx 端口),要按标签换算成真正的沙盒端口登记,预览地址也走域名。"""
    monkeypatch.setenv("BLADE_APP_DOMAIN", "app.localhost:81")
    session = SimpleNamespace(
        id="session-1", user_id="user-1", shared=False, solution_id="app-dev"
    )
    engine = _FakeEngine(session)
    captured: dict[str, object] = {}

    class Store(_PortLeaseStoreBase):
        def register_port_preview(self, **kwargs):
            captured.update(kwargs)
            return SimpleNamespace(host_port=21000, preview_path="/app?view=compact")

    async def listening(_session_id: str):
        return (PortListener(port=21000, pid=7, command="node vite", cwd="/root/app"),)

    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(
        sessions_routes, "_session_host_ports", lambda _session_id: {21000}
    )
    monkeypatch.setattr(sessions_routes, "_sandbox_listeners", listening)
    monkeypatch.setattr(sessions_routes, "_sync_port_observations", lambda *_args: None)
    monkeypatch.setattr(
        sessions_routes, "_app_dev_port_scope", lambda _session_id: ("project", "7")
    )
    monkeypatch.setattr(sessions_routes, "get_agent_board_store", Store)
    monkeypatch.setattr(sessions_routes, "get_host_id", lambda: "host-1")

    result = await sessions_routes.register_session_preview(
        "session-1",
        sessions_routes.RegisterSessionPreviewRequest(
            url="http://21000-session-1-test.app.localhost:81/app?view=compact"
        ),
        "user-1",
    )

    assert captured["host_port"] == 21000
    assert captured["preview_path"] == "/app?view=compact"
    assert result == {
        "preview_url": "http://21000-session-1-test.app.localhost:81/app?view=compact"
    }


def test_probe_session_url_accepts_domain_access_url(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("BLADE_APP_DOMAIN", raising=False)
    session = SimpleNamespace(
        id="session-1", user_id="user-1", shared=False, solution_id="app-dev"
    )
    engine = _FakeEngine(session)
    opened: dict[str, object] = {}

    class Response:
        status = 200
        headers = {}

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return None

    def fake_urlopen(req, timeout=None):
        opened["url"] = req.full_url
        opened["method"] = req.get_method()
        opened["timeout"] = timeout
        return Response()

    request = Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/",
            "headers": [(b"origin", b"http://agent.ba.test")],
        }
    )
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(
        sessions_routes,
        "_allowed_preview_ports",
        lambda _session_id, _session: {21000},
    )
    monkeypatch.setattr(sessions_routes, "internal_urlopen", fake_urlopen)

    result = sessions_routes.probe_session_url(
        "session-1",
        "http://21000-session-1-test.app.localhost/app?view=compact",
        request,
        "user-1",
    )

    assert result == {"reachable": True, "requires_proxy": False}
    assert opened == {
        "url": "http://127.0.0.1:21000/app?view=compact",
        "method": "HEAD",
        "timeout": 3,
    }


def test_probe_session_url_probes_https_domain_over_plain_http(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """公网 https 预览域名探测本机回环时必须降为明文 http——沙盒端口不终结 TLS。"""
    monkeypatch.delenv("BLADE_APP_DOMAIN", raising=False)
    session = SimpleNamespace(
        id="session-1", user_id="user-1", shared=False, solution_id="app-dev"
    )
    engine = _FakeEngine(session)
    opened: dict[str, object] = {}

    class Response:
        status = 200
        headers = {}

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return None

    def fake_urlopen(req, timeout=None):
        opened["url"] = req.full_url
        return Response()

    request = Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/",
            "headers": [(b"origin", b"https://agent.ba.test")],
        }
    )
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(
        sessions_routes,
        "_allowed_preview_ports",
        lambda _session_id, _session: {21040},
    )
    monkeypatch.setattr(sessions_routes, "internal_urlopen", fake_urlopen)

    result = sessions_routes.probe_session_url(
        "session-1",
        "https://21040-session-1-test.apps.ba.test/",
        request,
        "user-1",
    )

    assert result == {"reachable": True, "requires_proxy": False}
    assert opened["url"] == "http://127.0.0.1:21040/"


def test_probe_session_url_rejects_unassigned_loopback_port(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session = SimpleNamespace(
        id="session-1", user_id="user-1", shared=False, solution_id="app-dev"
    )
    engine = _FakeEngine(session)
    opened: list[str] = []

    def fake_urlopen(req, timeout=None):
        opened.append(req.full_url)
        raise AssertionError("unassigned port must not be probed")

    request = Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/",
            "headers": [(b"origin", b"http://agent.ba.test")],
        }
    )
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(
        sessions_routes,
        "_allowed_preview_ports",
        lambda _session_id, _session: {21000},
    )
    monkeypatch.setattr(sessions_routes, "internal_urlopen", fake_urlopen)

    with pytest.raises(HTTPException) as exc_info:
        sessions_routes.probe_session_url(
            "session-1",
            "http://127.0.0.1:8020/api/version",
            request,
            "user-1",
        )

    assert exc_info.value.status_code == 400
    assert opened == []


@pytest.mark.asyncio
@pytest.mark.parametrize("browser_host", ["localhost", "127.0.0.1", "192.168.130.55", "[::1]"])
async def test_acquire_app_dev_port_returns_a_port_without_a_service_name(
    monkeypatch: pytest.MonkeyPatch, browser_host: str,
) -> None:
    session = SimpleNamespace(
        id="session-1",
        user_id="user-1",
        shared=False,
        solution_id="app-dev",
    )
    engine = _FakeEngine(session)


    class Pool:
        def list_user_block(self, _user_id: str):
            return [SimpleNamespace(host_port=21000)]

    class Store(_PortLeaseStoreBase):
        def acquire_port_lease(self, **_kwargs):
            return SimpleNamespace(id=23, host_port=21000)

        def list_scope_port_leases(self, **_kwargs):
            return []

    async def listening(_session_id: str):
        return ()

    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(sessions_routes, "get_sandbox_port_pool", Pool)
    monkeypatch.setattr(sessions_routes, "get_agent_board_store", Store)
    monkeypatch.setattr(sessions_routes, "_sandbox_listeners", listening)
    monkeypatch.setattr(sessions_routes, "_sync_port_observations", lambda *_args: None)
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

    monkeypatch.delenv("BLADE_APP_DOMAIN", raising=False)
    result = await sessions_routes.acquire_session_port("session-1", "user-1")

    assert result["port"] == 21000
    assert result["held_ports"] == []
    assert result["access_url"] is None
    assert result["local_url"] == "http://127.0.0.1:21000"
    assert "http://127.0.0.1:21000" in result["message"]
    assert "不要发给用户" in result["message"]

    monkeypatch.setenv("BLADE_APP_DOMAIN", "app.localhost")
    domain_result = await sessions_routes.acquire_session_port("session-1", "user-1")
    assert (
        domain_result["access_url"] == "http://21000-session-1-test.app.localhost"
    )
    assert domain_result["local_url"] == "http://127.0.0.1:21000"
    assert "http://21000-session-1-test.app.localhost" in domain_result["message"]
    assert "不要自己拼 host:port" in domain_result["message"]

    # Box without any public URL configuration: acquire -> show preview -> reopen.
    from blade_agent.host import service_endpoints
    from blade_agent.server.session_access import SessionAccessHost
    monkeypatch.delenv("BLADE_APP_DOMAIN", raising=False)
    monkeypatch.delenv("BLADE_PUBLIC_API_URL", raising=False)
    monkeypatch.setenv("BLADE_SERVICE_SANDBOX_URL", "bss:19090")
    monkeypatch.setattr(service_endpoints, "public_service_url", lambda _name: None)
    access = SessionAccessHost(scheme="http", host=browser_host, port=8020)
    event_loop_thread = threading.get_ident()
    def browser_origin(_session_id):
        assert threading.get_ident() != event_loop_thread, "origin file read blocked the event loop"
        return access
    monkeypatch.setattr(sessions_routes, "get_session_access_host_store", lambda: SimpleNamespace(get=browser_origin))
    box_result = await sessions_routes.acquire_session_port("session-1", "user-1")
    expected = f"http://{browser_host}:21000/"
    assert box_result["access_url"] == expected
    assert box_result["local_url"] == "http://127.0.0.1:21000"
    assert box_result["via_gateway"]
    async def running(_session_id):
        return (PortListener(port=21000, pid=42, command="node vite", cwd="/root/app"),)
    monkeypatch.setattr(sessions_routes, "_sandbox_listeners", running)
    captured = {}
    def register(**kwargs):
        captured.update(kwargs)
        return SimpleNamespace()
    monkeypatch.setattr(Store, "register_port_preview", staticmethod(register), raising=False)
    monkeypatch.setattr(sessions_routes, "_session_host_ports", lambda _: {21000})
    preview = await sessions_routes.register_session_preview("session-1", sessions_routes.RegisterSessionPreviewRequest(url=expected+"docs/index.html?view=compact"), "user-1")
    assert preview["preview_url"] == expected+"docs/index.html?view=compact"
    assert captured["preview_path"] == "/docs/index.html?view=compact"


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

    class Store(_PortLeaseStoreBase):
        def acquire_port_lease(self, **_kwargs):
            return SimpleNamespace(id=23, host_port=21000)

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
            (),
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

    class Store(_PortLeaseStoreBase):
        def acquire_port_lease(self, **_kwargs):
            return SimpleNamespace(id=23, host_port=21000)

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

    lease = sessions_routes._acquire_session_port_sync(
        "session-1",
        "user-1",
        (),
    )

    assert lease.host_port == 21000
    assert transferred == [("session-1", 7)]


def test_port_acquire_rejects_project_lease_if_attachment_rolls_back(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """租约总是新建的，挂载状态变化就要把它撤掉，不能留下悬空的端口。"""
    session = SimpleNamespace(id="session-1", user_id="user-1")
    engine = _FakeEngine(session)

    class Pool:
        def list_user_block(self, _user_id: str):
            return [SimpleNamespace(host_port=21000)]

    deleted: list[int] = []

    class Store(_PortLeaseStoreBase):
        def acquire_port_lease(self, **_kwargs):
            return SimpleNamespace(id=23, host_port=21000)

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
            (),
        )

    assert exc_info.value.status_code == 409
    assert deleted == [23]


def _release_store(monkeypatch: pytest.MonkeyPatch, released: list[int]):
    session = SimpleNamespace(
        id="session-1",
        user_id="user-1",
        shared=False,
        solution_id="app-dev",
    )

    class Store(_PortLeaseStoreBase):
        def release_port_lease(self, **kwargs):
            port = int(kwargs["host_port"])
            if port != 21000:
                return None
            released.append(port)
            return SimpleNamespace(host_port=port)

    monkeypatch.setattr(sessions_routes, "get_engine", lambda: _FakeEngine(session))
    monkeypatch.setattr(sessions_routes, "get_agent_board_store", Store)
    monkeypatch.setattr(
        sessions_routes,
        "_app_dev_port_scope",
        lambda _session_id: ("project", "7"),
    )
    monkeypatch.setattr(sessions_routes, "get_host_id", lambda: "host-1")


def test_port_release_returns_the_port_to_the_pool(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    released: list[int] = []
    _release_store(monkeypatch, released)

    result = sessions_routes._release_session_port_sync(
        "session-1",
        "user-1",
        21000,
        set(),
    )

    assert result["port"] == 21000
    assert released == [21000]


def test_port_release_refuses_while_the_service_is_still_running(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    released: list[int] = []
    _release_store(monkeypatch, released)

    with pytest.raises(HTTPException) as exc_info:
        sessions_routes._release_session_port_sync(
            "session-1",
            "user-1",
            21000,
            {21000},
        )

    assert exc_info.value.status_code == 409
    assert released == []


def test_port_release_rejects_a_port_this_app_does_not_hold(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    released: list[int] = []
    _release_store(monkeypatch, released)

    with pytest.raises(HTTPException) as exc_info:
        sessions_routes._release_session_port_sync(
            "session-1",
            "user-1",
            21009,
            set(),
        )

    assert exc_info.value.status_code == 404
    assert released == []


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


@pytest.mark.asyncio
async def test_compact_session_returns_skipped_instead_of_500(monkeypatch) -> None:
    """切不出摘要段、历史太短、planning 模式都是正常结果，不能冒泡成 500。"""
    session = SimpleNamespace(id="session-1", user_id="user-1", shared=False)

    class _CompactEngine:
        def get_session(self, session_id: str):
            return session

        async def run_manual_compaction(self, session_id: str):
            raise CompactionSkipped("history too short")

    monkeypatch.setattr(sessions_routes, "get_engine", lambda: _CompactEngine())

    result = await sessions_routes.compact_session("session-1", user_id="user-1")

    assert result == {"status": "skipped", "message": "无需整理：history too short"}


class _ReplayPreviewEngine:
    """回放 preview 只用到会话查询、来源校验和运行快照三件事。"""

    def __init__(self, session, *, snapshot_error: Exception | None = None) -> None:
        self._session = session
        self._snapshot_error = snapshot_error
        self.session_manager = object()

    def get_session(self, session_id: str):
        return self._session if session_id == self._session.id else None

    def get_session_solution_snapshot(self, _session_id: str):
        if self._snapshot_error is not None:
            raise self._snapshot_error
        return object()


def test_create_replay_session_queues_session_created_broadcast(monkeypatch) -> None:
    source = SimpleNamespace(id="session-1", user_id="user-1")
    engine = SimpleNamespace(
        get_session=lambda session_id: source if session_id == source.id else None,
        create_replay_session=lambda *_args, **_kwargs: "replay-1",
    )
    background_tasks = BackgroundTasks()
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)

    result = sessions_routes.create_replay_session(
        "session-1",
        sessions_routes.CreateReplaySessionRequest(),
        background_tasks,
        user_id="user-1",
    )

    assert result == {"session_id": "replay-1"}
    assert len(background_tasks.tasks) == 1
    assert background_tasks.tasks[0].args == ("user-1", "replay-1")


def _replay_preview(monkeypatch, engine, *, user_id: str, validate=lambda *_a, **_k: None):
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(sessions_routes, "validate_replay_source", validate)
    return sessions_routes.get_replay_preview("session-1", user_id=user_id)


def test_replay_preview_supported_for_owner(monkeypatch) -> None:
    session = SimpleNamespace(id="session-1", user_id="user-1", shared=False, intent="pwd")

    result = _replay_preview(monkeypatch, _ReplayPreviewEngine(session), user_id="user-1")

    assert result["supported"] is True
    assert result["reason"] is None


def test_replay_preview_rejects_non_owner(monkeypatch) -> None:
    """项目协作者能读别人的会话，但 POST /replay 走 _get_owned_session 会 403。"""
    session = SimpleNamespace(id="session-1", user_id="user-1", shared=True, intent="pwd")

    result = _replay_preview(monkeypatch, _ReplayPreviewEngine(session), user_id="user-2")

    assert result["supported"] is False
    assert result["reason"] == "只能回放自己的对话"


def test_replay_preview_rejects_incomplete_snapshot(monkeypatch) -> None:
    """缺 Skill 快照的会话要在这里就拦住，不能等到真正创建时才炸。"""
    session = SimpleNamespace(id="session-1", user_id="user-1", shared=False, intent="pwd")
    engine = _ReplayPreviewEngine(
        session,
        snapshot_error=sessions_routes.CorruptedSessionError("运行快照不完整"),
    )

    result = _replay_preview(monkeypatch, engine, user_id="user-1")

    assert result["supported"] is False
    assert "运行快照不完整" in result["reason"]


def test_replay_preview_rejects_unsupported_source(monkeypatch) -> None:
    session = SimpleNamespace(id="session-1", user_id="user-1", shared=False, intent="pwd")

    def _reject(*_args, **_kwargs):
        raise sessions_routes.ReplayModeError("不支持包含并行处理的会话")

    result = _replay_preview(
        monkeypatch,
        _ReplayPreviewEngine(session),
        user_id="user-1",
        validate=_reject,
    )

    assert result["supported"] is False
    assert "并行" in result["reason"]


@pytest.mark.asyncio
async def test_resume_returns_runner_admission_failure_without_changing_history(monkeypatch):
    from unittest.mock import AsyncMock
    from blade_agent.host.sessions import SessionStatus
    from blade_agent.host.sessions.activity_lease import SessionCapacityError

    session = SimpleNamespace(user_id="u1", status=SessionStatus.INTERRUPTED)
    engine = _FakeEngine(session)
    engine.has_running_chat = AsyncMock(return_value=False)
    engine._chat = AsyncMock(side_effect=SessionCapacityError(2))
    background = {}
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(sessions_routes, "get_background_sessions", lambda: background)
    monkeypatch.setattr(sessions_routes, "get_agent_board_store_optional", lambda: None)
    monkeypatch.setattr(sessions_routes, "_registry_token", AsyncMock(return_value=None))

    with pytest.raises(HTTPException, match="每用户 2 个") as error:
        await sessions_routes.resume_session_rest("session-1", SimpleNamespace(user_id="u1"))
    assert error.value.status_code == 409
    assert background == {}
    assert session.status == SessionStatus.INTERRUPTED
    assert engine._chat.call_args.kwargs.get("run_owner") is None


def test_probe_cross_node_preview_uses_owning_bss(monkeypatch):
    from blade_agent.host.sandbox import _bss_mirror
    monkeypatch.setenv('BLADE_SANDBOX_CLUSTER_URL', 'http://os.internal')
    monkeypatch.setenv('BLADE_PUBLIC_API_URL', 'https://agent.example.com')
    monkeypatch.delenv('BLADE_APP_DOMAIN', raising=False)
    session = SimpleNamespace(id='session-1', user_id='user-1', shared=False, solution_id='app-dev')
    engine = _FakeEngine(session)
    engine._sandbox_subject_for_user = lambda _: 'oauth-subject'
    monkeypatch.setattr(sessions_routes, 'get_engine', lambda: engine)
    monkeypatch.setattr(sessions_routes, '_allowed_preview_ports', lambda *_: {21020})
    monkeypatch.setattr(_bss_mirror, 'preview_target', lambda user, port: ('http://bss-node/api/preview/'+user+'/'+str(port), {'Authorization':'Bearer node-secret'}))
    seen=[]
    class Response:
        status=200
        headers={}
        def __enter__(self): return self
        def __exit__(self, *_): pass
    def open_url(req, **kwargs):
        seen.append((req.full_url, req.get_header('Authorization')))
        return Response()
    monkeypatch.setattr(sessions_routes, 'internal_urlopen', open_url)
    from starlette.requests import Request
    request=Request({'type':'http','headers':[]})
    result=sessions_routes.probe_session_url('session-1','https://agent.example.com/proxy/session-1/21020/docs/index.html?q=1',request,'user-1')
    assert result['reachable']
    assert seen == [('http://bss-node/api/preview/oauth-subject/21020/docs/index.html?q=1','Bearer node-secret')]


@pytest.mark.asyncio
async def test_explicit_available_model_bypasses_removed_saved_preference(monkeypatch):
    from blade_agent.server.auth import AuthenticatedUser

    class SelectionReached(Exception):
        pass

    def invalid_default(_user):
        raise ValueError("saved preference was revoked")

    selected = []
    def validate(model, user):
        selected.append((model, user))
        return model
    async def continue_creation(*args, **kwargs):
        raise SelectionReached()
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: SimpleNamespace(resolve_default_model=invalid_default))
    monkeypatch.setattr(sessions_routes, "validate_model_selection", validate)
    monkeypatch.setattr(sessions_routes, "_resolve_session_solution_input", continue_creation)
    with pytest.raises(SelectionReached):
        await sessions_routes.create_session(
            sessions_routes.CreateSessionRequest(intent="recover", model="available-model"),
            AuthenticatedUser(user_id="alice", username="alice", avatar_url=None),
        )
    assert selected == [("available-model", "alice")]
