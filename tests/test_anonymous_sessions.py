"""Anonymous capability isolation across HTTP, resources and LLM credentials."""
from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest
from fastapi import FastAPI, Depends, Request
from fastapi.testclient import TestClient

from blade_agent.host.sessions import SessionIndex
from blade_agent.host.sessions.anonymous import AnonymousSessionStore, OWNER_PREFIX, session_token
from blade_agent.server import deps
from blade_agent.server.anonymous_sessions import authenticate_anonymous_request


@pytest.fixture
def anonymous(tmp_path, monkeypatch):
    index = SessionIndex(tmp_path)
    store = AnonymousSessionStore(tmp_path / ".sessions.db")
    sid = str(uuid4())
    owner = OWNER_PREFIX + sid
    index.create(sid, "anonymous", user_id=owner, memory_enabled=False, is_persistent=True)
    store.register(sid, "creator")
    engine = SimpleNamespace(_workspace=tmp_path, _resolve_session_user_id=lambda _: owner)
    monkeypatch.setattr(deps, "get_engine", lambda: engine)
    return sid, owner, store, index, engine


def test_capability_is_registered_and_scoped(anonymous, monkeypatch):
    sid, owner, store, index, _ = anonymous
    import blade_agent.server.anonymous_sessions as access

    async def license_check(_token):
        pass
    monkeypatch.setattr(access, "enforce_license", license_check)
    app = FastAPI()

    async def authenticate(request: Request):
        return await authenticate_anonymous_request(request, allow_query_token=True)

    @app.api_route("/{path:path}", methods=["GET", "POST", "PUT", "DELETE"])
    def resource(auth=Depends(authenticate)):
        return {"user": auth.user_id if auth else None}

    with TestClient(app) as client:
        headers = {"Authorization": "Bearer " + session_token(sid)}
        assert client.get(f"/api/sessions/{sid}/messages", headers=headers).json() == {"user": owner}
        assert client.get(f"/api/sessions/{sid}/files/report.txt?token={session_token(sid)}").status_code == 200
        for method, path in [("POST", "/api/sessions"), ("GET", "/api/admin/users"), ("GET", f"/api/sessions/{sid}/serve/untrusted.html"), ("GET", f"/api/sessions/{sid}/configuration"),
                             ("GET", f"/api/sessions/{uuid4()}/messages"),
                             ("PUT", f"/api/sessions/{sid}/env"),
                             ("POST", f"/api/sessions/{sid}/plugins/private:activation")]:
            assert client.request(method, path, headers=headers).status_code == 403
        unknown = str(uuid4())
        index.create(unknown, "ordinary UUID", user_id="creator")
        assert client.get(f"/api/sessions/{unknown}", headers={"Authorization": "Bearer " + session_token(unknown)}).status_code == 404
        index.delete(sid)
        assert store.creator(sid) is None
        assert client.get(f"/api/sessions/{sid}", headers=headers).status_code == 404


def test_anonymous_tools_never_receive_creator_pat(anonymous, monkeypatch):
    sid, _, _, _, engine = anonymous
    monkeypatch.setattr(deps, "_get_or_refresh_token", lambda *_, **__: pytest.fail("account PAT resolved for anonymous tools"))
    monkeypatch.setattr(deps, "_api_key_store", SimpleNamespace(first_active_v3_plaintext=lambda user: "creator-pat" if user == "creator" else None))
    resolver = deps._make_env_resolver(
        SimpleNamespace(get_env_bucket=lambda user, bucket: {"PRIVATE": "secret"} if user == "creator" else {}),
        deps.RuntimeEnvStore(),
        SimpleNamespace(_resolve_session_user_id=engine._resolve_session_user_id, get_session=lambda _: SimpleNamespace(session_env={})),
    )
    env = resolver(sid, None)
    assert env["BLADE_API_TOKEN"] == session_token(sid)
    assert "PRIVATE" not in env
    assert deps.get_user_model_pat(OWNER_PREFIX + sid) == "creator-pat"
    from blade_agent.host.llm.config import LLMProfile
    from blade_agent.server.model_request import user_model_profile
    profile = user_model_profile(LLMProfile(model="test", api_base="http://model", model_auth_mode="current_user"), OWNER_PREFIX + sid)
    assert profile.api_key == "creator-pat"
    assert profile.extra_headers["X-User-ID"] == "creator"


def test_anonymous_home_bypasses_blade_os(anonymous, monkeypatch):
    sid, owner, _, _, _ = anonymous
    from blade_agent.host._engine_runtime import _resolve_user_home_host_path
    monkeypatch.setenv("BLADE_SERVICE_OS_URL", "http://unreachable")
    assert _resolve_user_home_host_path(SimpleNamespace(user_id=owner)) is None
    assert UUID(sid).version == 4


def test_anonymous_bss_runtime_uses_local_metadata_home(tmp_path, monkeypatch):
    from blade_agent.host._engine_runtime import EngineRuntimeMixin
    from blade_agent.host.sessions import SessionManager

    user_id = OWNER_PREFIX + str(uuid4())
    class Runtime(EngineRuntimeMixin):
        def __init__(self):
            self._session_manager = SessionManager(tmp_path)

    runtime = Runtime()
    monkeypatch.setenv("BLADE_SERVICE_SANDBOX_URL", "localhost:9090")
    monkeypatch.setenv("BLADE_SANDBOX_SERVICE_TOKEN", "test-token")
    monkeypatch.delenv("BLADE_SERVICE_OS_URL", raising=False)

    home = EngineRuntimeMixin._ensure_user_home(runtime, user_id)

    assert home == runtime._session_manager.local_user_home(user_id)
    assert home.is_dir()



def test_quota_serializes_concurrent_creates_and_delete_frees_slot(tmp_path):
    from concurrent.futures import ThreadPoolExecutor
    from blade_agent.host.sessions.anonymous import AnonymousSessionLimitError
    index = SessionIndex(tmp_path)
    store = AnonymousSessionStore(tmp_path / ".sessions.db")
    ids = [str(uuid4()) for _ in range(10)]
    for sid in ids:
        index.create(sid, "anonymous", user_id=OWNER_PREFIX + sid)

    def register(sid):
        try:
            store.register(sid, "creator")
            return True
        except AnonymousSessionLimitError:
            return False

    with ThreadPoolExecutor(max_workers=10) as pool:
        assert sum(pool.map(register, ids)) == 6
    retained = store.list_for_creator("creator")
    assert len(retained) == 6
    assert store.list_for_creator("other") == []
    index.delete(retained[0]["id"])
    pending = next(sid for sid in ids if store.creator(sid) is None and index.get(sid))
    assert register(pending)
    assert len(store.list_for_creator("creator")) == 6


def test_management_requires_creator_and_keeps_failed_delete_slot(anonymous, monkeypatch):
    from unittest.mock import AsyncMock
    from blade_agent.server.routes import anonymous_sessions as routes
    from blade_agent.server.auth import AuthenticatedUser
    sid, _, store, index, engine = anonymous
    engine.delete_session_async = AsyncMock(side_effect=RuntimeError("cleanup failed"))
    monkeypatch.setattr(routes, "get_engine", lambda: engine)
    from blade_agent.server.routes import sessions as common
    from unittest.mock import Mock
    engine.get_session = index.get
    monkeypatch.setattr(common, "get_engine", lambda: engine)
    monkeypatch.setattr(common, "get_agent_board_store_optional", lambda: None)
    monkeypatch.setattr(common, "_close_session_browser_tabs", AsyncMock())
    queue = SimpleNamespace(delete_session_queue=AsyncMock())
    env = SimpleNamespace(clear=Mock())
    monkeypatch.setattr(common, "get_session_message_queue", lambda: queue)
    monkeypatch.setattr(common, "get_runtime_env_store", lambda: env)
    app = FastAPI()
    app.include_router(routes.router)
    identity = {"user": "other"}
    app.dependency_overrides[routes.get_current_auth] = lambda: AuthenticatedUser(user_id=identity["user"], username=identity["user"], avatar_url=None, token="account")
    with TestClient(app) as client:
        assert client.get("/api/anonymous-sessions").json() == []
        assert client.delete(f"/api/anonymous-sessions/{sid}").status_code == 404
        engine.delete_session_async.assert_not_awaited()
        identity["user"] = "creator"
        assert client.get("/api/anonymous-sessions").json()[0]["id"] == sid
        assert client.delete(f"/api/anonymous-sessions/{sid}").status_code == 409
        assert store.creator(sid) == "creator"
        async def delete(session_id):
            index.delete(session_id)
            return True
        engine.delete_session_async.side_effect = delete
        assert client.delete(f"/api/anonymous-sessions/{sid}").json() == {"deleted": True}
        assert store.list_for_creator("creator") == []
        queue.delete_session_queue.assert_awaited_once_with(sid)
        env.clear.assert_called_once_with(sid)


@pytest.mark.asyncio
async def test_owned_teardown_releases_ports_only_after_bss_reset_and_home(tmp_path):
    from contextlib import asynccontextmanager
    from blade_agent.host import _engine_computer as computer
    events = []
    @asynccontextmanager
    async def lock(*_args):
        yield

    reset_calls = 0

    class BSSProvider:
        async def reset(self, *, confirmed):
            nonlocal reset_calls
            reset_calls += 1
            events.append(("bss-reset", confirmed))
            return reset_calls > 1

        async def disconnect(self):
            events.append("disconnect")

    provider = BSSProvider()

    async def ensure_user_home(_user_id):
        return tmp_path

    engine = SimpleNamespace(
        _workspace=tmp_path, _home_mount_reset_guard=lock,
        ensure_user_home_async=ensure_user_home,
        _build_user_sandbox_provider=lambda *_args, **_kwargs: provider,
        _home_volume_marker=lambda _: tmp_path / "marker",
        _session_manager=SimpleNamespace(purge_persistent_user_workspace=lambda _: events.append("home")),
        _sandbox_port_releaser=lambda _: events.append("ports"),
    )
    with pytest.raises(RuntimeError, match="BSS"):
        await computer.EngineComputerMixin._delete_anonymous_computer_owned(engine, "anonymous-owner")
    assert events == [("bss-reset", True), "disconnect"]
    events.clear()
    await computer.EngineComputerMixin._delete_anonymous_computer_owned(engine, "anonymous-owner")
    assert events == [("bss-reset", True), "home", "ports", "disconnect"]


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", [False, True], ids=["cancel-drains-delete", "failed-teardown-keeps-quota"])
async def test_owned_delete_preserves_registration_until_teardown(anonymous, failure):
    import asyncio
    from unittest.mock import AsyncMock
    from blade_agent.host._engine_session_state import EngineSessionStateMixin
    sid, _, store, index, engine = anonymous
    entered, release = asyncio.Event(), asyncio.Event()
    async def teardown(_owner):
        assert store.creator(sid) == "creator"
        entered.set()
        await release.wait()
        if failure:
            raise RuntimeError("Docker unavailable")
    engine._session_manager = SimpleNamespace(index=index, workspace=engine._workspace, runtime_state_dir=lambda _: None)
    engine._runtime_lifecycle = lambda: None
    engine._stop_native_provider_session = AsyncMock()
    engine._cleanup_session_state = lambda _: None
    engine._execution_runtime = SimpleNamespace(drop_session_async=AsyncMock())
    engine._payload_log_store = SimpleNamespace(close_session=AsyncMock())
    engine._delete_anonymous_computer_owned = teardown
    engine._delete_session_under_resource_lock = (
        EngineSessionStateMixin._delete_session_under_resource_lock.__get__(engine)
    )
    engine._purge_deleted_session_files = lambda *_: None
    engine._delete_session_runtime_binding = lambda _: None
    task = asyncio.create_task(EngineSessionStateMixin._delete_session_owned(engine, sid))
    await asyncio.wait_for(entered.wait(), 1)
    if not failure:
        task.cancel()
    release.set()
    with pytest.raises(RuntimeError if failure else asyncio.CancelledError):
        await task
    assert (store.creator(sid) == "creator") is failure
    assert (index.get(sid) is not None) is failure
    assert engine._payload_log_store.close_session.await_count == 1


@pytest.mark.asyncio
async def test_creation_requires_durable_pat_only_for_account_models(monkeypatch):
    from unittest.mock import AsyncMock
    from fastapi import HTTPException
    from blade_agent.server.auth import AuthenticatedUser
    from blade_agent.server.routes import sessions
    registry = AsyncMock(return_value="ephemeral-registry-token")
    monkeypatch.setattr(sessions, "get_registry_pat_for_user_async", registry)
    auth = AuthenticatedUser(user_id="creator", username="creator", avatar_url=None, token="account")
    engine = SimpleNamespace(resolve_model_profile=lambda _: SimpleNamespace(model_auth_mode="current_user"))
    monkeypatch.setattr(deps, "_api_key_store", SimpleNamespace(first_active_v3_plaintext=lambda _: None))
    with pytest.raises(HTTPException) as error:
        await sessions._prepare_anonymous_model(engine, None, auth)
    assert error.value.status_code == 422
    monkeypatch.setattr(deps, "_api_key_store", SimpleNamespace(first_active_v3_plaintext=lambda _: "durable-pat"))
    await sessions._prepare_anonymous_model(engine, None, auth)
    engine.resolve_model_profile = lambda _: SimpleNamespace(model_auth_mode="fixed_key")
    registry.reset_mock()
    await sessions._prepare_anonymous_model(engine, None, auth)
    registry.assert_not_awaited()


def test_public_anonymous_detail_redacts_env_and_feedback_scope(anonymous, monkeypatch):
    from blade_agent.server.routes import sessions_helpers as helpers
    from blade_agent.host.sessions.anonymous import allows_http
    sid, owner, _, index, _ = anonymous
    from dataclasses import replace
    session = replace(index.get(sid), session_env={"API_KEY": "private"})
    monkeypatch.setattr(helpers, "_session_enable_thinking", lambda _: None)
    monkeypatch.setattr(helpers, "_sandbox_ports_for_session", lambda _: [])
    payload = helpers._session_to_dict(session, owner, include_env=True)
    assert payload["anonymous"] is True
    assert "env" not in payload
    assert allows_http("PUT", f"/api/sessions/{sid}/turns/assistant-entry/feedback", sid)
    assert not allows_http("PUT", f"/api/sessions/{uuid4()}/turns/assistant-entry/feedback", sid)
    assert not allows_http("PUT", f"/api/sessions/{sid}/turns/extra/assistant-entry/feedback", sid)


def test_anonymous_app_dev_is_rejected_before_creation():
    from fastapi import HTTPException
    from blade_agent.host.solutions import BuiltinSolutionRef, CreateWithLatestSolution
    from blade_agent.server.routes.sessions import _ResolvedSessionSolution, _validate_anonymous_solution
    with pytest.raises(HTTPException) as error:
        _validate_anonymous_solution(_ResolvedSessionSolution(CreateWithLatestSolution(BuiltinSolutionRef("app-dev")), None))
    assert error.value.status_code == 422
    assert "软件工厂" in error.value.detail
    _validate_anonymous_solution(_ResolvedSessionSolution(None, None))


@pytest.mark.asyncio
async def test_idle_quota_delete_keeps_tabs_if_session_resumed(anonymous, monkeypatch):
    from unittest.mock import AsyncMock
    from fastapi import HTTPException
    from blade_agent.server.routes import sessions as routes

    sid, owner, _, index, engine = anonymous
    engine.get_session = index.get
    engine.delete_session_async = AsyncMock(side_effect=ValueError("匿名对话正在运行，请稍后重试"))
    monkeypatch.setattr(routes, "get_engine", lambda: engine)
    monkeypatch.setattr(routes, "get_agent_board_store_optional", lambda: None)
    close_tabs = AsyncMock()
    monkeypatch.setattr(routes, "_close_session_browser_tabs", close_tabs)
    with pytest.raises(HTTPException, match="正在运行"):
        await routes.delete_session_owned(sid, user_id=owner, delete_workspace=False, require_idle=True)
    close_tabs.assert_not_awaited()
    engine.delete_session_async.assert_awaited_once_with(sid, require_idle=True)
    assert index.get(sid) is not None
