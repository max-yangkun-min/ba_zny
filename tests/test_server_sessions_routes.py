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

from blade_agent.host.solutions import (
    HubSolutionRef,
    SolutionManifestIdFilter,
    SolutionSourceFilter,
)
from blade_agent.host.sandbox.listener_probe import PortListener
from blade_agent.host.projections.types import ContentBlock, TurnProjection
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
    _turn_preview,
    _turn_text,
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


def test_list_sessions_filters_hub_coordinate_before_pagination(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    candidates = [
        _make_session(
            id="org-a-2",
            solution_id="org-a/foo",
            solution_ref=HubSolutionRef(org="org-a", name="foo"),
            user_id="user-1",
        ),
    ]
    list_calls: list[dict[str, object]] = []
    engine = SimpleNamespace(
        list_sessions=lambda **kwargs: list_calls.append(kwargs) or candidates,
        count_sessions=lambda **_kwargs: 2,
    )
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(sessions_routes, "get_user_db", lambda: object())
    monkeypatch.setattr(
        sessions_routes,
        "ensure_user_examples_imported",
        lambda **_kwargs: None,
    )

    payload = sessions_routes.list_sessions(
        template_id_prefix=None,
        solution_id="foo",
        solution_registry_id="org-a/foo",
        q=None,
        limit=1,
        offset=1,
        user_id="user-1",
    )

    assert [item["id"] for item in payload["items"]] == ["org-a-2"]
    assert payload["items"][0]["solution_id"] == "org-a/foo"
    assert payload["items"][0]["solution_ref"] == {
        "source": "hub",
        "org": "org-a",
        "name": "foo",
    }
    assert payload["total"] == 2
    assert list_calls[0]["limit"] == 1
    assert list_calls[0]["offset"] == 1
    assert list_calls[0]["solution_filter"] == SolutionSourceFilter(
        HubSolutionRef(org="org-a", name="foo")
    )


def test_list_sessions_accepts_snapshot_solution_id_filter(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[dict[str, object]] = []
    engine = SimpleNamespace(
        list_sessions=lambda **kwargs: calls.append(kwargs) or [],
        count_sessions=lambda **kwargs: calls.append(kwargs) or 0,
    )
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(sessions_routes, "get_user_db", lambda: object())
    monkeypatch.setattr(
        sessions_routes,
        "ensure_user_examples_imported",
        lambda **_kwargs: None,
    )

    payload = sessions_routes.list_sessions(
        template_id_prefix=None,
        solution_id=" temporary-upload ",
        solution_registry_id=None,
        q=None,
        limit=20,
        offset=0,
        user_id="user-1",
    )

    assert payload["total"] == 0
    assert [call["solution_filter"] for call in calls] == [
        SolutionManifestIdFilter("temporary-upload"),
        SolutionManifestIdFilter("temporary-upload"),
    ]


def test_list_sessions_rejects_invalid_hub_solution_filter_with_guidance(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = SimpleNamespace(
        list_sessions=lambda **_kwargs: pytest.fail("invalid filter reached storage"),
        count_sessions=lambda **_kwargs: pytest.fail("invalid filter reached storage"),
    )
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(sessions_routes, "get_user_db", lambda: object())
    monkeypatch.setattr(
        sessions_routes,
        "ensure_user_examples_imported",
        lambda **_kwargs: None,
    )

    with pytest.raises(HTTPException) as exc_info:
        sessions_routes.list_sessions(
            template_id_prefix=None,
            solution_id=None,
            solution_registry_id="malformed",
            q=None,
            limit=20,
            offset=0,
            user_id="user-1",
        )

    assert exc_info.value.status_code == 422
    assert "组织/名称" in str(exc_info.value.detail)
    assert "上传临时 Solution 文件" in str(exc_info.value.detail)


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


def _probe_runtime(monkeypatch: pytest.MonkeyPatch, output: str) -> list[str]:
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

    # 登记的是标签里的沙盒端口 21000,不是 URL 里的 nginx 端口 81
    assert captured["host_port"] == 21000
    assert captured["preview_path"] == "/app?view=compact"
    # 预览地址回域名形态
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
async def test_acquire_app_dev_port_returns_a_port_without_a_service_name(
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

    class Store(_PortLeaseStoreBase):
        def acquire_port_lease(self, **_kwargs):
            return SimpleNamespace(id=23, host_port=21000)

        def list_scope_port_leases(self, **_kwargs):
            return []

    async def listening(_session_id: str):
        return ()

    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(sessions_routes, "get_session_runtime_index", RuntimeIndex)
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

    # 没配对外域名、也没有 access host 时 access_url 为 None(维持旧行为)
    monkeypatch.delenv("BLADE_APP_DOMAIN", raising=False)
    result = await sessions_routes.acquire_session_port("session-1", "user-1")

    assert result["port"] == 21000
    assert result["held_ports"] == []
    assert result["access_url"] is None
    # 沙盒内自测走回环地址,和给用户的对外地址是两个用途。
    assert result["local_url"] == "http://127.0.0.1:21000"
    assert "http://127.0.0.1:21000" in result["message"]
    assert "不要发给用户" in result["message"]

    # 配了对外域名:access_url 用域名地址(nginx 反代到沙盒端口)
    monkeypatch.setenv("BLADE_APP_DOMAIN", "app.localhost")
    domain_result = await sessions_routes.acquire_session_port("session-1", "user-1")
    assert (
        domain_result["access_url"] == "http://21000-session-1-test.app.localhost"
    )
    assert domain_result["local_url"] == "http://127.0.0.1:21000"
    assert "http://21000-session-1-test.app.localhost" in domain_result["message"]
    assert "不要自己拼 host:port" in domain_result["message"]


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


def test_session_preview_content_proxy_route_is_removed() -> None:
    assert not any(
        "/preview-proxy/" in route.path for route in sessions_routes.router.routes
    )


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


# preview 是给界面提前禁用入口用的，它和 POST /replay 少查一项，
# 用户就会遇到"按钮能点、点了报错"。以下三项都真实漏过。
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


# ---------------------------------------------------------------------------
# 消息导航：GET /api/sessions/{id}/turn-index 与 /turns?from_entry_id=
# ---------------------------------------------------------------------------


def _patch_session_history(
    monkeypatch: pytest.MonkeyPatch,
    projected: list[SimpleNamespace],
    store: object | None = None,
) -> None:
    """把 turns / turn-index 两个 handler 依赖的引擎与会话读取换成桩。"""
    history_store = store if store is not None else SimpleNamespace(active_branch="main")
    engine = SimpleNamespace(
        display_name_for_tool=lambda name: name,
        session_manager=SimpleNamespace(history_store=lambda _sid: history_store),
        get_mode=lambda *_args, **_kwargs: "executing",
    )
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(
        sessions_routes,
        "_get_readable_session",
        lambda *_args, **_kwargs: SimpleNamespace(user_id="u1"),
    )
    monkeypatch.setattr(
        sessions_routes.ProjectionBuilder,
        "from_history",
        lambda self, *_args, **_kwargs: projected,
    )


def _projected_turn(
    turn_id: str,
    role: str,
    loop_id: str,
    content: str,
    started_at: str | None = None,
) -> TurnProjection:
    return TurnProjection(
        id=turn_id,
        sequence=0,
        turn_id=turn_id,
        loop_id=loop_id,
        role=role,
        status="completed",
        blocks=[ContentBlock(type="text", content=content)],
        started_at=started_at,
    )


def test_turn_index_preview_collapses_whitespace_and_truncates() -> None:
    """导航标题的取文本口径：折叠空白、截 80 字，与前端 contentPreview 一致。"""
    wrapped = SimpleNamespace(
        blocks=[SimpleNamespace(content="  先 commit。\n 另外线上没有持久化数据库吗？  ")]
    )
    assert _turn_preview(_turn_text(wrapped)) == "先 commit。 另外线上没有持久化数据库吗？"

    long_text = SimpleNamespace(blocks=[SimpleNamespace(content="x" * 200)])
    assert _turn_preview(_turn_text(long_text)) == f"{'x' * 80}…"


def test_turn_index_preview_reads_part_array_content() -> None:
    """带上下文卡片 / 附件发出的消息，content 存的是 part 数组而不是字符串。"""
    with_context = SimpleNamespace(
        blocks=[
            SimpleNamespace(
                content=[
                    {"type": "text", "text": "看看这个"},
                    {"type": "image_url", "image_url": {"url": "data:..."}},
                    {"type": "text", "text": " 再帮我改改"},
                ]
            )
        ]
    )
    assert _turn_preview(_turn_text(with_context)) == "看看这个 再帮我改改"

    only_image = SimpleNamespace(
        blocks=[SimpleNamespace(content=[{"type": "image_url", "image_url": {"url": "x"}}])]
    )
    assert _turn_preview(_turn_text(only_image)) == ""

    # 数组里混进非 dict（历史脏数据）也不能抛。
    malformed = SimpleNamespace(
        blocks=[SimpleNamespace(content=["裸字符串", {"type": "text", "text": "有效"}])]
    )
    assert _turn_preview(_turn_text(malformed)) == "有效"


def test_turn_index_lists_navigable_user_speeches_in_order(monkeypatch) -> None:
    """目录只收根循环里渲染成用户发言的轮，顺序即历史顺序，entry_id 可直接当游标。"""
    long_reminder = (
        "<system-reminder>\n以下后台任务已完成：\n"
        "- task-abc123: 部署到预发环境\n- task-def456: 跑完整回归\n"
        "日志: /root/blade/runtime/2026-09-12/run.log\n</system-reminder>"
    )
    assert len(long_reminder) > 80, "用例前提：这条内部提示必须比截断阈值长"

    # 只发一张图、没有正文的多模态发言：时间线里渲染得出来，目录不能丢掉它。
    image_only = SimpleNamespace(
        turn_id="t-image",
        role="user",
        loop_id="root",
        started_at=None,
        blocks=[
            SimpleNamespace(
                type="text",
                content=[
                    {"type": "image_url", "image_url": {"url": "data:image/png;base64,x"}}
                ],
            )
        ],
    )
    # AskUserQuestion 的回答以助手轮落盘，但在消息列表里渲染成一条用户消息。
    answered = SimpleNamespace(
        turn_id="t-answer",
        role="assistant",
        loop_id="root",
        started_at="2026-09-14T10:05:00Z",
        blocks=[SimpleNamespace(type="ask_user_answer", content={"answer": "用 B 方案"})],
    )
    # 非原生恢复路径会把同一个回答写成"标记 + 紧随其后一条**逐字**相同的用户消息"，
    # 消息列表只留后者（客户端 materialize() 是逐字比较）。
    paired_answer = "按 A 方案\n补充：先跑一遍回归"
    paired_marker = SimpleNamespace(
        turn_id="t-paired-marker",
        role="assistant",
        loop_id="root",
        started_at="2026-09-14T10:06:00Z",
        blocks=[SimpleNamespace(type="ask_user_answer", content={"answer": paired_answer})],
    )
    paired_message = _projected_turn(
        "t-paired-message", "user", "root", paired_answer, "2026-09-14T10:06:01Z"
    )
    # 只差空白的另一种形态：客户端逐字比较时两行都渲染，目录就必须两条都列，
    # 否则那一条点不到。
    spaced_answer = "按 B 方案\n补充：这次多一个换行\n"
    spaced_marker = SimpleNamespace(
        turn_id="t-spaced-marker",
        role="assistant",
        loop_id="root",
        started_at="2026-09-14T10:07:00Z",
        blocks=[SimpleNamespace(type="ask_user_answer", content={"answer": spaced_answer})],
    )
    spaced_message = _projected_turn(
        "t-spaced-message", "user", "root", "按 B 方案 补充：这次多一个换行", "2026-09-14T10:07:01Z"
    )
    # 标记后面跟的是**助手**消息、正文恰好逐字相同：客户端的相邻去重只在"下一条投影消息
    # 是 user 角色"时才丢标记，这一行照样画得出来，目录里就不能少它（少了点过去只报加载失败）。
    echoed_answer = "同一条正文"
    echoed_marker = SimpleNamespace(
        turn_id="t-echoed-marker",
        role="assistant",
        loop_id="root",
        started_at="2026-09-14T10:08:00Z",
        blocks=[SimpleNamespace(type="ask_user_answer", content={"answer": echoed_answer})],
    )
    echoed_reply = _projected_turn(
        "t-echoed-reply", "assistant", "root", echoed_answer, "2026-09-14T10:08:01Z"
    )
    # 带附件 / 上下文卡片发出的发言存的是 MessageContentPart[]：客户端那两行都渲染
    # （`next.content === message.content` 是数组和字符串，永不相等），目录也得两条都列。
    parts_answer = "看图，这条是重点"
    parts_marker = SimpleNamespace(
        turn_id="t-parts-marker",
        role="assistant",
        loop_id="root",
        started_at="2026-09-14T10:09:00Z",
        blocks=[SimpleNamespace(type="ask_user_answer", content={"answer": parts_answer})],
    )
    # 子循环消息夹在标记和它那条重复的用户消息之间：客户端那边相邻去重跑在 UI 过滤子循环
    # 之前，子循环消息会把相邻打断、两行都渲染；目录也得两条都列。
    child_broken_marker = SimpleNamespace(
        turn_id="t-child-broken-marker",
        role="assistant",
        loop_id="root",
        started_at="2026-09-14T10:10:00Z",
        blocks=[SimpleNamespace(type="ask_user_answer", content={"answer": "中间隔了子循环"})],
    )
    child_between = _projected_turn(
        "t-child-between", "user", "child-1", "子循环里的一句", "2026-09-14T10:10:01Z"
    )
    child_broken_message = _projected_turn(
        "t-child-broken-message", "user", "root", "中间隔了子循环", "2026-09-14T10:10:02Z"
    )
    # 标记和它那条重复的用户消息之间夹着一条**不渲染**的 system 通知（bg:started）：
    # 客户端 materialize() 根本不为它产生消息，相邻没被打断，两行合成一行——目录也得只留一条，
    # 否则点标记那条只会走到"没能滚动到它"。
    silent_marker = SimpleNamespace(
        turn_id="t-silent-marker",
        role="assistant",
        loop_id="root",
        started_at="2026-09-14T10:11:00Z",
        blocks=[SimpleNamespace(type="ask_user_answer", content={"answer": "中间隔了不渲染的通知"})],
    )
    silent_notification = SimpleNamespace(
        turn_id="t-silent-notification",
        role="system",
        loop_id="root",
        started_at="2026-09-14T10:11:01Z",
        tool_calls=[],
        blocks=[
            SimpleNamespace(
                type="system_notification",
                content={"notification_type": "bg:started", "title": "后台任务已启动"},
            )
        ],
    )
    silent_message = _projected_turn(
        "t-silent-message", "user", "root", "中间隔了不渲染的通知", "2026-09-14T10:11:02Z"
    )
    # 标记和它那条重复的用户消息之间夹着一条 **context** 投影：客户端先把它投影成消息、
    # 之后才做相邻去重，所以相邻被打断、两行都渲染。这类轮在服务端可能是 system 角色，
    # 但（和 compaction / plan_status 一样）照样会渲染，不能当成"不渲染的轮"筛掉。
    context_marker = SimpleNamespace(
        turn_id="t-context-marker",
        role="assistant",
        loop_id="root",
        started_at="2026-09-14T10:12:00Z",
        blocks=[SimpleNamespace(type="ask_user_answer", content={"answer": "中间隔了 context"})],
    )
    context_between = SimpleNamespace(
        turn_id="t-context-between",
        role="system",
        loop_id="root",
        kind="context",
        started_at="2026-09-14T10:12:01Z",
        tool_calls=[],
        blocks=[],
    )
    context_message = _projected_turn(
        "t-context-message", "user", "root", "中间隔了 context", "2026-09-14T10:12:02Z"
    )
    # 两问同答：两条**连着**的回答标记内容逐字相同。客户端那边第二条也投影成一条用户消息，
    # 于是第一条命中相邻去重、列表里不留它；目录里留着它才是点不到（点过去只有"没能滚动到它"）。
    repeated_first = SimpleNamespace(
        turn_id="t-repeat-first",
        role="assistant",
        loop_id="root",
        started_at="2026-09-14T10:13:00Z",
        blocks=[SimpleNamespace(type="ask_user_answer", content={"answer": "是"})],
    )
    repeated_second = SimpleNamespace(
        turn_id="t-repeat-second",
        role="assistant",
        loop_id="root",
        started_at="2026-09-14T10:13:01Z",
        blocks=[SimpleNamespace(type="ask_user_answer", content={"answer": "是"})],
    )
    repeated_tail = _projected_turn(
        "t-repeat-tail", "user", "root", "还有别的吗", "2026-09-14T10:13:02Z"
    )
    parts_message = SimpleNamespace(
        turn_id="t-parts-message",
        role="user",
        loop_id="root",
        started_at="2026-09-14T10:09:01Z",
        blocks=[
            SimpleNamespace(
                type="text",
                content=[
                    {"type": "text", "text": parts_answer},
                    {"type": "image_url", "image_url": {"url": "data:image/png;base64,x"}},
                ],
            )
        ],
    )

    projected = [
        _projected_turn("t-reminder", "user", "root", long_reminder),
        _projected_turn("t-real", "user", "root", "帮我看下这个报错", "2026-09-14T10:00:00Z"),
        _projected_turn("t-subagent", "user", "child-1", "子循环里的发言"),
        _projected_turn("t-reply", "assistant", "root", "回复不算用户发言"),
        answered,
        paired_marker,
        paired_message,
        spaced_marker,
        spaced_message,
        echoed_marker,
        echoed_reply,
        parts_marker,
        parts_message,
        child_broken_marker,
        child_between,
        child_broken_message,
        silent_marker,
        silent_notification,
        silent_message,
        context_marker,
        context_between,
        context_message,
        repeated_first,
        repeated_second,
        repeated_tail,
        image_only,
    ]
    _patch_session_history(monkeypatch, projected)

    result = sessions_routes.get_session_turn_index("s1", user_id="u1")

    assert [item.entry_id for item in result.items] == [
        "t-real",
        "t-answer",
        "t-paired-message",
        "t-spaced-marker",
        "t-spaced-message",
        "t-echoed-marker",
        "t-parts-marker",
        "t-parts-message",
        "t-child-broken-marker",
        "t-child-broken-message",
        "t-silent-message",
        "t-context-marker",
        "t-context-message",
        "t-repeat-second",
        "t-repeat-tail",
        "t-image",
    ]
    assert result.items[0].preview == "帮我看下这个报错"
    assert result.items[0].created_at == "2026-09-14T10:00:00Z"
    assert result.items[1].preview == "用 B 方案"
    # 配对的那两条只留用户消息这一条，标记不进目录（标记那条没有对应的行）。
    assert result.items[2].preview == "按 A 方案 补充：先跑一遍回归"
    # 只差空白的那一对：两条都在（客户端两行都渲染）。
    assert result.items[3].preview == "按 B 方案 补充：这次多一个换行"
    assert result.items[4].preview == "按 B 方案 补充：这次多一个换行"
    # 后面跟助手消息的那条标记留着（客户端不去重）。
    assert result.items[5].preview == "同一条正文"
    # 结构化 content 的那一对也两条都留：客户端那边数组永远不等于字符串。
    assert result.items[6].preview == "看图，这条是重点"
    assert result.items[7].preview == "看图，这条是重点"
    # 中间夹了子循环消息的那一对：两条都留（客户端那边相邻被打断）。
    assert result.items[8].preview == "中间隔了子循环"
    assert result.items[9].preview == "中间隔了子循环"
    # 中间隔了不渲染的 system 通知的那一对：标记被去重掉，只留用户消息那条。
    assert result.items[10].preview == "中间隔了不渲染的通知"
    # 中间夹着 context 投影的那一对：两条都留（相邻被打断）。
    assert result.items[11].preview == "中间隔了 context"
    assert result.items[12].preview == "中间隔了 context"
    # 两问同答：只留第二条（第一条在列表里已经被去重掉了）。
    assert result.items[13].entry_id == "t-repeat-second"
    assert result.items[14].preview == "还有别的吗"
    # 纯图片发言保留，空标题由前端兜底。
    assert result.items[15].preview == ""


def test_turn_index_reads_back_externalized_user_speech(monkeypatch, tmp_path) -> None:
    """超长的用户发言被外部化后，目录仍要判得出它是不是内部提示。

    后台任务完成提醒可以有十几 KB，落盘时就是一个 `__FILE__:` 引用：只看引用的话
    判据等于没跑，这条内部提示会变成一条空白、点过去也没有对应行的死条目。
    """
    from blade_agent.host.sessions.history import JsonlHistoryStore

    session_root = tmp_path / "session"
    store = JsonlHistoryStore(session_root)
    store.create_header(session_id="s1")
    reminder = (
        "<system-reminder>\n以下后台任务已完成：\n"
        + "日志: /root/blade/runtime/2026-09-12/run.log\n" * 400
        + "</system-reminder>"
    )
    store.append({"kind": "message", "message": {"role": "user", "content": reminder}})
    store.append(
        {"kind": "message", "message": {"role": "user", "content": "帮我看看这个报错"}}
    )
    reloaded = JsonlHistoryStore(session_root)
    persisted = (session_root / ".blade" / "history" / "session.jsonl").read_text()
    assert "__FILE__:" in persisted, "用例前提：这条内部提示必须被外部化"

    engine = SimpleNamespace(
        display_name_for_tool=lambda name: name,
        session_manager=SimpleNamespace(history_store=lambda _sid: reloaded),
    )
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(
        sessions_routes,
        "_get_readable_session",
        lambda *_args, **_kwargs: SimpleNamespace(user_id="u1"),
    )

    result = sessions_routes.get_session_turn_index("s1", user_id="u1")

    assert [item.preview for item in result.items] == ["帮我看看这个报错"]


def test_turn_index_dedupes_externalized_duplicate_of_answer(monkeypatch, tmp_path) -> None:
    """回答标记后面那条重复的用户消息被外部化时，仍然要按**物化后的原文**去重。

    客户端比较的是 `/turns` 物化出来的原文；拿 `__FILE__:` 引用去比永远不同，标记那条
    会被留在目录里——而它在消息列表里根本没有对应的行，点过去只能走到"没能滚动到它"。
    """
    from blade_agent.host.sessions.history import JsonlHistoryStore

    session_root = tmp_path / "session"
    store = JsonlHistoryStore(session_root)
    store.create_header(session_id="s1")
    long_answer = "按 A 方案\n" + "补充：先跑一遍回归，再看后台任务。\n" * 200
    store.append({"kind": "message", "message": {"role": "user", "content": long_answer}})
    reloaded = JsonlHistoryStore(session_root)
    persisted = (session_root / ".blade" / "history" / "session.jsonl").read_text()
    assert "__FILE__:" in persisted, "用例前提：这条用户消息必须被外部化"

    marker = SimpleNamespace(
        turn_id="t-marker",
        role="assistant",
        loop_id="root",
        started_at="2026-09-14T10:20:00Z",
        blocks=[SimpleNamespace(type="ask_user_answer", content={"answer": long_answer})],
    )
    externalized_message = SimpleNamespace(
        turn_id="t-externalized",
        role="user",
        loop_id="root",
        started_at="2026-09-14T10:20:01Z",
        blocks=[SimpleNamespace(type="text", content="__FILE__:placeholder")],
    )
    # 投影里那条用户消息存的是引用，原文由 history store 读回。
    externalized_ref = next(
        entry["message"]["content"]
        for entry in reloaded.all_entries(materialize_external=False)
        if isinstance(entry.get("message", {}).get("content"), str)
        and entry["message"]["content"].startswith("__FILE__:")
    )
    externalized_message.blocks[0].content = externalized_ref

    _patch_session_history(monkeypatch, [marker, externalized_message], store=reloaded)

    result = sessions_routes.get_session_turn_index("s1", user_id="u1")

    assert [item.entry_id for item in result.items] == ["t-externalized"]


def test_turn_index_keeps_literal_file_ref_answer(monkeypatch, tmp_path) -> None:
    """回答正文以 ``__FILE__:`` 开头时也不能当引用去读盘。

    回答正文不会被外部化（只有消息正文会）：读不到会把可见的回答变成空标题；读到同名的别的
    文件更糟——拿无关内容去比，会把客户端还画着的标记去重掉。
    """
    from blade_agent.host.sessions.history import JsonlHistoryStore

    session_root = tmp_path / "session"
    store = JsonlHistoryStore(session_root)
    store.create_header(session_id="s1")
    literal = "__FILE__:history/not-a-real-file.txt"
    store.append({"kind": "message", "message": {"role": "user", "content": "参考这个文件"}})
    # 落一个同名的外部化文件：判据要是真去读，就会拿它的内容去比。
    externalized_dir = session_root / ".blade" / "history"
    externalized_dir.mkdir(parents=True, exist_ok=True)
    (externalized_dir / "not-a-real-file.txt").write_text("别的内容")
    reloaded = JsonlHistoryStore(session_root)
    marker = SimpleNamespace(
        turn_id="t-literal-answer",
        role="assistant",
        loop_id="root",
        started_at="2026-09-14T10:40:00Z",
        blocks=[SimpleNamespace(type="ask_user_answer", content={"answer": literal})],
    )
    _patch_session_history(monkeypatch, [marker], store=reloaded)

    result = sessions_routes.get_session_turn_index("s1", user_id="u1")

    assert [item.entry_id for item in result.items] == ["t-literal-answer"]
    assert result.items[0].preview == literal


def test_turn_index_reads_each_externalized_turn_once(monkeypatch, tmp_path) -> None:
    """目录每次刷新都会扫完整段历史：同一条外部化发言不该为判据、去重、预览各读一遍盘。"""
    from blade_agent.host.sessions.history import JsonlHistoryStore

    session_root = tmp_path / "session"
    store = JsonlHistoryStore(session_root)
    store.create_header(session_id="s1")
    long_answer = "按 A 方案\n" + "补充：先跑一遍回归。\n" * 400
    store.append({"kind": "message", "message": {"role": "user", "content": long_answer}})
    reloaded = JsonlHistoryStore(session_root)
    assert "__FILE__:" in (session_root / ".blade" / "history" / "session.jsonl").read_text(), (
        "用例前提：这条用户消息必须被外部化"
    )
    reads: list[str] = []
    original_read = reloaded.read_externalized

    def counting_read(reference: str) -> str | None:
        reads.append(reference)
        return original_read(reference)

    monkeypatch.setattr(reloaded, "read_externalized", counting_read)
    externalized_ref = next(
        entry["message"]["content"]
        for entry in reloaded.all_entries(materialize_external=False)
        if isinstance(entry.get("message", {}).get("content"), str)
        and entry["message"]["content"].startswith("__FILE__:")
    )
    marker = SimpleNamespace(
        turn_id="t-marker",
        role="assistant",
        loop_id="root",
        started_at="2026-09-14T10:30:00Z",
        blocks=[SimpleNamespace(type="ask_user_answer", content={"answer": long_answer})],
    )
    externalized_message = SimpleNamespace(
        turn_id="t-externalized-once",
        role="user",
        loop_id="root",
        started_at="2026-09-14T10:30:01Z",
        blocks=[SimpleNamespace(type="text", content=externalized_ref)],
    )
    _patch_session_history(monkeypatch, [marker, externalized_message], store=reloaded)

    result = sessions_routes.get_session_turn_index("s1", user_id="u1")

    assert [item.entry_id for item in result.items] == ["t-externalized-once"]
    assert reads == [externalized_ref]


def test_turn_index_does_not_read_externalized_assistant_turns(monkeypatch, tmp_path) -> None:
    """助手轮的长回答也会被外部化，但它们永远进不了目录：不为它们读盘。

    目录每次刷新都会扫完整段历史，长会话里每个长回答读一次，这条"轻量"接口就被拖重了。
    """
    from blade_agent.host.sessions.history import JsonlHistoryStore

    session_root = tmp_path / "session"
    store = JsonlHistoryStore(session_root)
    store.create_header(session_id="s1")
    long_reply = "好的，下面是详细说明。\n" + "补充说明。\n" * 2000
    store.append({"kind": "message", "message": {"role": "assistant", "content": long_reply}})
    store.append({"kind": "message", "message": {"role": "user", "content": "继续说"}})
    reloaded = JsonlHistoryStore(session_root)
    assert "__FILE__:" in (session_root / ".blade" / "history" / "session.jsonl").read_text(), (
        "用例前提：这条助手消息必须被外部化"
    )
    reads: list[str] = []
    original_read = reloaded.read_externalized

    def counting_read(reference: str) -> str | None:
        reads.append(reference)
        return original_read(reference)

    monkeypatch.setattr(reloaded, "read_externalized", counting_read)
    assistant_ref = next(
        entry["message"]["content"]
        for entry in reloaded.all_entries(materialize_external=False)
        if isinstance(entry.get("message", {}).get("content"), str)
        and entry["message"]["content"].startswith("__FILE__:")
    )
    projected = [
        SimpleNamespace(
            turn_id="t-long-assistant",
            role="assistant",
            loop_id="root",
            started_at="2026-09-14T10:50:00Z",
            blocks=[SimpleNamespace(type="text", content=assistant_ref)],
        ),
        _projected_turn("t-user", "user", "root", "继续说", "2026-09-14T10:50:01Z"),
    ]
    _patch_session_history(monkeypatch, projected, store=reloaded)

    result = sessions_routes.get_session_turn_index("s1", user_id="u1")

    assert [item.entry_id for item in result.items] == ["t-user"]
    assert reads == [], "助手轮的引用不该被读回"


def test_turn_index_does_not_materialize_externalized_results(monkeypatch, tmp_path) -> None:
    """目录不读外部化的工具结果，也不把 `__FILE__:` 引用当标题露出去。"""
    from blade_agent.host.sessions.history import JsonlHistoryStore

    session_root = tmp_path / "session"
    store = JsonlHistoryStore(session_root)
    store.create_header(session_id="s1")

    def fail_if_materialized(self, message):  # noqa: ANN001
        raise AssertionError("目录不该物化外部化消息")

    monkeypatch.setattr(
        JsonlHistoryStore, "_maybe_internalize_message", fail_if_materialized
    )

    store.append(
        {
            "kind": "message",
            "message": {"role": "assistant", "content": "工具输出" * 4000},
        }
    )
    # 用户发言本身也可能被外部化（贴了一大段文本）：标题要取 _display_content。
    store.append(
        {
            "kind": "message",
            "message": {
                "role": "user",
                "content": "贴了一大段日志" * 2000,
                "_display_content": "帮我看下这个报错",
            },
        }
    )
    reloaded = JsonlHistoryStore(session_root)
    persisted = (session_root / ".blade" / "history" / "session.jsonl").read_text()
    assert "__FILE__:" in persisted, "用例前提：这两条消息都必须被外部化"

    engine = SimpleNamespace(
        display_name_for_tool=lambda name: name,
        session_manager=SimpleNamespace(history_store=lambda _sid: reloaded),
    )
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(
        sessions_routes,
        "_get_readable_session",
        lambda *_args, **_kwargs: SimpleNamespace(user_id="u1"),
    )

    result = sessions_routes.get_session_turn_index("s1", user_id="u1")

    assert [item.preview for item in result.items] == ["帮我看下这个报错"]


def test_turns_from_entry_id_returns_window_through_latest(monkeypatch) -> None:
    """定位窗口从目标发言一直到最新，并给出能继续向上翻页的 next_before。"""
    projected = [
        _projected_turn("t1", "user", "root", "第一问"),
        _projected_turn("t2", "assistant", "root", "第一答"),
        _projected_turn("t3", "user", "root", "第二问"),
        _projected_turn("t4", "assistant", "root", "第二答"),
    ]
    _patch_session_history(monkeypatch, projected)

    page = sessions_routes.get_session_turns_page(
        "s1", limit=40, before=None, from_entry_id="t3", user_id="u1"
    )

    assert [turn["turn_id"] for turn in page.turns] == ["t3", "t4"]
    # 窗口首条就是目标本身：再往上滚时 `before=t3` 能无缝接回原有分页语义。
    assert page.next_before == "t3"
    assert page.current_mode == "executing"


def test_turns_from_entry_id_at_session_start_has_no_older_cursor(monkeypatch) -> None:
    """目标是会话第一条发言时没有更早的历史，next_before 必须是 None。"""
    projected = [
        _projected_turn("t1", "user", "root", "第一问"),
        _projected_turn("t2", "assistant", "root", "第一答"),
    ]
    _patch_session_history(monkeypatch, projected)

    page = sessions_routes.get_session_turns_page(
        "s1", limit=40, before=None, from_entry_id="t1", user_id="u1"
    )

    assert [turn["turn_id"] for turn in page.turns] == ["t1", "t2"]
    assert page.next_before is None


def test_turns_from_entry_id_rejects_unknown_entry(monkeypatch) -> None:
    """目标不在当前分支、历史里也没有时是 404，不能回一个空窗口。"""
    _patch_session_history(monkeypatch, [_projected_turn("t1", "user", "root", "问题")])

    with pytest.raises(HTTPException) as excinfo:
        sessions_routes.get_session_turns_page(
            "s1", limit=40, before=None, from_entry_id="missing", user_id="u1"
        )

    assert excinfo.value.status_code == 404
    assert excinfo.value.detail["code"] == "entry_not_found"


def test_turns_from_entry_id_reports_entry_left_on_discarded_branch(monkeypatch) -> None:
    """发言还在历史文件里、但已不在当前分支时是 409：目录过期，客户端该重拉。"""

    class _BranchingStore:
        active_branch = "cur"

        def entry_exists(self, entry_id: str) -> bool:
            return entry_id == "t-old"

    _patch_session_history(
        monkeypatch,
        [_projected_turn("t1", "user", "root", "当前分支的问题")],
        _BranchingStore(),
    )

    with pytest.raises(HTTPException) as excinfo:
        sessions_routes.get_session_turns_page(
            "s1", limit=40, before=None, from_entry_id="t-old", user_id="u1"
        )

    assert excinfo.value.status_code == 409
    assert excinfo.value.detail["code"] == "entry_not_in_branch"


def test_turns_rejects_before_combined_with_from_entry_id(monkeypatch) -> None:
    """向后翻页与定位是两种语义，混在一起是调用错误。"""
    _patch_session_history(monkeypatch, [_projected_turn("t1", "user", "root", "问题")])

    with pytest.raises(HTTPException) as excinfo:
        sessions_routes.get_session_turns_page(
            "s1", limit=40, before="t1", from_entry_id="t1", user_id="u1"
        )

    assert excinfo.value.status_code == 400
    assert excinfo.value.detail["code"] == "invalid_history_query"


@pytest.mark.asyncio
async def test_resume_rejects_capacity_before_accepting_or_changing_history(monkeypatch):
    import contextlib
    from blade_agent.host.sessions import SessionStatus
    from blade_agent.host.sessions.activity_lease import SessionCapacityError

    session = SimpleNamespace(user_id="u1", status=SessionStatus.INTERRUPTED)
    engine = _FakeEngine(session)
    engine.has_running_chat = lambda _: False
    engine._chat_operation = lambda _: contextlib.nullcontext()

    def capacity(_):
        raise SessionCapacityError(2)

    engine._chat_capacity = capacity
    background = {}
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(sessions_routes, "get_background_sessions", lambda: background)
    monkeypatch.setattr(sessions_routes, "get_agent_board_store_optional", lambda: None)
    monkeypatch.setattr(sessions_routes, "get_socketio_server", lambda: None)
    monkeypatch.setattr(sessions_routes, "create_socket_bridge", lambda *_: None)

    async def registry_token(_):
        return None

    monkeypatch.setattr(sessions_routes, "_registry_token", registry_token)
    with pytest.raises(HTTPException, match="每用户 2 个") as error:
        await sessions_routes.resume_session_rest("session-1", SimpleNamespace(user_id="u1"))
    assert error.value.status_code == 409
    assert background == {}
    assert session.status == SessionStatus.INTERRUPTED
