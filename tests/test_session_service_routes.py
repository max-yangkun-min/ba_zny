from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from starlette.requests import Request

from blade_agent.host.agent_board.models import (
    AgentBoardTaskRunState,
    AgentBoardTaskStatus,
)
from blade_agent.host.agent_board.store import AgentBoardStore
from blade_agent.host.sessions import SessionIndex, SessionStatus
from blade_agent.host.sessions.runtime_index import SessionRuntimeIndex
from blade_agent.server.session_route_proxy import SessionRouteProxy
from blade_agent.server.session_service_routes import (
    SessionServiceRouteStore,
    _RouteCache,
    current_service_url_from_env,
    extract_session_id_from_path,
)


def test_extract_session_id_from_path() -> None:
    assert extract_session_id_from_path("/api/sessions/abc123") == "abc123"
    assert extract_session_id_from_path("/api/sessions/abc123/files/a.txt") == "abc123"
    assert (
        extract_session_id_from_path("/api/browser-extension/sessions/abc123/send")
        == "abc123"
    )
    assert (
        extract_session_id_from_path("/api/browser-extension/sessions/abc123/stop")
        == "abc123"
    )
    assert extract_session_id_from_path("/api/session-assets/abc123") is None


def test_current_service_url_from_explicit_env(monkeypatch) -> None:  # noqa: ANN001
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "ba-1:8020/")

    assert current_service_url_from_env() == "http://ba-1:8020"


def test_current_service_url_returns_none_when_unset(monkeypatch) -> None:  # noqa: ANN001
    monkeypatch.delenv("BLADE_AGENT_SERVICE_URL", raising=False)

    assert current_service_url_from_env() is None


@pytest.mark.asyncio
async def test_session_route_proxy_is_disabled_when_service_url_unset(
    monkeypatch,
    tmp_path: Path,
) -> None:  # noqa: ANN001
    monkeypatch.delenv("BLADE_AGENT_SERVICE_URL", raising=False)
    store = SessionServiceRouteStore(tmp_path / ".sessions.db")
    store.bind("session-1", "http://ba-2:8020")
    proxy = SessionRouteProxy(store)

    scope = {
        "type": "http",
        "method": "GET",
        "path": "/api/sessions/session-1/files/PHASE.json",
        "query_string": b"",
        "headers": [],
        "server": ("testserver", 80),
        "scheme": "http",
        "client": ("127.0.0.1", 1234),
    }
    request = Request(scope, receive=lambda: {"type": "http.request", "body": b""})
    called = False

    async def call_next(_request: Request):  # noqa: ANN001
        nonlocal called
        called = True
        return object()

    response = await proxy.dispatch(request, call_next)
    await proxy.close()

    assert proxy.enabled is False
    assert called is True
    assert response is not None


@pytest.mark.asyncio
async def test_session_route_proxy_can_route_project_scoped_session_action(
    monkeypatch,
    tmp_path: Path,
) -> None:  # noqa: ANN001
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "http://ba-1:8020")
    store = SessionServiceRouteStore(tmp_path / ".sessions.db")
    store.bind("task-session", "http://ba-2:8020")
    proxy = SessionRouteProxy(store)
    proxied_requests: list[tuple[str, str]] = []

    async def fake_proxy(request: Request, service_url: str, session_id: str) -> object:
        proxied_requests.append((service_url, session_id))
        return object()

    monkeypatch.setattr(proxy, "_proxy", fake_proxy)
    scope = {
        "type": "http",
        "method": "POST",
        "path": "/api/agent-board/projects/7/board-tasks/4/stop",
        "query_string": b"",
        "headers": [],
        "server": ("testserver", 80),
        "scheme": "http",
        "client": ("127.0.0.1", 1234),
    }
    request = Request(scope, receive=lambda: {"type": "http.request", "body": b""})

    response = await proxy.proxy_if_remote(request, "task-session")
    await proxy.close()

    assert response is not None
    assert proxied_requests == [("http://ba-2:8020", "task-session")]


def test_session_service_route_store_upserts(tmp_path: Path) -> None:
    store = SessionServiceRouteStore(tmp_path / ".sessions.db")

    store.bind("session-1", "http://ba-1:8020")
    store.bind("session-1", "ba-2:8020")

    target = store.target_for_session("session-1")
    assert target is not None
    assert target.session_id == "session-1"
    assert target.service_url == "http://ba-2:8020"
    assert store.target_for_session("missing") is None


def _counting_store(tmp_path: Path, **cache_kwargs: Any) -> tuple[Any, list[int]]:
    """建一个会数「实际查了几次库」的 store。"""
    store = SessionServiceRouteStore(
        tmp_path / ".sessions.db", cache=_RouteCache(**cache_kwargs)
    )
    queries = [0]
    real = store._sessionmaker

    def counting(*args: Any, **kwargs: Any) -> Any:
        queries[0] += 1
        return real(*args, **kwargs)

    store._sessionmaker = counting  # type: ignore[assignment]
    return store, queries


def test_route_lookup_is_cached_after_the_first_hit(tmp_path: Path) -> None:
    """归属只在创建时写一次，所以查到的结果可以直接缓存。

    这个查询挂在路由中间件上，每个 /api/sessions/* 请求都要走一次，直连 PG 时
    实测 p50 1.67ms，且是同步调用、跑在事件循环上（#2785）。
    """
    store, queries = _counting_store(tmp_path)
    store.bind("session-1", "http://ba-1:8020")
    # bind 自己写的值直接进缓存，所以第一次读就不该查库。
    before = queries[0]

    for _ in range(5):
        target = store.target_for_session("session-1")
        assert target is not None
        assert target.service_url == "http://ba-1:8020"

    assert queries[0] == before
    assert store.cache.hits == 5


def test_missing_route_is_never_cached(tmp_path: Path) -> None:
    """查不到不写缓存——这条是本缓存唯一的安全边界。

    ``None`` 里混着「路由启用前的老会话」「daemon 会话」这类永久没有归属的，
    也混着「行还没写进去」。后者一旦被缓存，这个 worker 会一直认为该会话归
    自己管，请求落在错的 worker 上、会话状态分裂，且只能靠重启进程恢复。

    退回去不会报错，所以这里正面盯住「每次都重新查库」和「行后来出现能立刻
    看见」两件事。
    """
    store, queries = _counting_store(tmp_path)

    assert store.target_for_session("not-bound-yet") is None
    assert store.target_for_session("not-bound-yet") is None
    assert queries[0] == 2, "反向结果被缓存了"

    # 行后来出现，必须立刻可见，不能被之前那次 None 挡住。
    store_writer = SessionServiceRouteStore(tmp_path / ".sessions.db")
    store_writer.bind("not-bound-yet", "http://ba-2:8020")

    target = store.target_for_session("not-bound-yet")
    assert target is not None
    assert target.service_url == "http://ba-2:8020"


def test_cached_route_expires_after_the_ttl(tmp_path: Path) -> None:
    """TTL 不是为了跟上变化（归属不变），是「万一将来加了会话迁移」的兜底上限。"""
    now = [1000.0]
    store, queries = _counting_store(tmp_path, ttl_seconds=300.0, clock=lambda: now[0])
    store.bind("session-1", "http://ba-1:8020")
    before = queries[0]

    now[0] += 299.0
    assert store.target_for_session("session-1") is not None
    assert queries[0] == before

    now[0] += 2.0
    assert store.target_for_session("session-1") is not None
    assert queries[0] == before + 1


def test_route_cache_is_capped(tmp_path: Path) -> None:
    """线上会话总数 4725 且还在涨，光靠 TTL 封不住内存。"""
    store = SessionServiceRouteStore(
        tmp_path / ".sessions.db", cache=_RouteCache(max_entries=3)
    )
    for index in range(10):
        store.bind(f"session-{index}", "http://ba-1:8020")

    assert len(store.cache._entries) <= 3
    # 被挤掉的条目回落到查库，答案仍然正确。
    target = store.target_for_session("session-0")
    assert target is not None
    assert target.service_url == "http://ba-1:8020"


def test_interrupt_stale_local_chats_is_owner_safe_and_idempotent(
    tmp_path: Path,
) -> None:
    index = SessionIndex(tmp_path)
    store = SessionServiceRouteStore(tmp_path / ".sessions.db")
    runtime_index = SessionRuntimeIndex(tmp_path)

    for session_id in (
        "local-stale",
        "local-active",
        "remote-stale",
        "unowned-stale",
        "local-waiting",
        "local-headless",
        "local-daemon",
    ):
        index.create(
            session_id,
            session_id,
            is_headless=session_id == "local-headless",
        )
        index.update_status(session_id, SessionStatus.RUNNING)
    index.update_status("local-waiting", SessionStatus.WAITING_FOR_INPUT)
    runtime_index.bind("local-daemon", "daemon", daemon_id="daemon-1")

    for session_id in (
        "local-stale",
        "local-active",
        "local-waiting",
        "local-headless",
        "local-daemon",
    ):
        store.bind(session_id, "http://ba-1:8020")
    store.bind("remote-stale", "http://ba-2:8020")

    assert (
        store.interrupt_stale_local_chats(
            service_url="http://ba-1:8020",
            active_session_ids={"local-active"},
        )
        == 1
    )
    assert index.get("local-stale").status is SessionStatus.INTERRUPTED  # type: ignore[union-attr]
    for session_id, expected in (
        ("local-active", SessionStatus.RUNNING),
        ("remote-stale", SessionStatus.RUNNING),
        ("unowned-stale", SessionStatus.RUNNING),
        ("local-waiting", SessionStatus.WAITING_FOR_INPUT),
        ("local-headless", SessionStatus.RUNNING),
        ("local-daemon", SessionStatus.RUNNING),
    ):
        assert index.get(session_id).status is expected  # type: ignore[union-attr]
    assert (
        store.interrupt_stale_local_chats(
            service_url="http://ba-1:8020",
            active_session_ids={"local-active"},
        )
        == 0
    )


def test_interrupt_stale_local_chats_spares_agent_board_task_runs(
    tmp_path: Path,
) -> None:
    """看板派的智能体执行有自己的启动恢复路径，不能被当成残留的普通会话结算。

    专业设计任务以前台身份建会话（要进左侧对话列表），所以 is_headless 不再够用
    来认这类会话——按「是不是某个 task_run 的会话」认才准。
    """
    db_path = tmp_path / ".sessions.db"
    index = SessionIndex(tmp_path)
    store = SessionServiceRouteStore(db_path)
    board = AgentBoardStore(db_path)

    project = board.create(
        user_id="u1",
        name="设计",
        description="",
        workspace_path="/root/design",
        create_mode="blank",
    )
    task = board.create_task(
        project.id,
        title="二手书交易",
        status=AgentBoardTaskStatus.TODO,
        assignee_type="agent",
        assignee_name="elite-design-designer",
        solution_id="elite-design",
        biz_role_id="elite-design-designer",
        origin_session_id="origin",
    )
    run = board.create_task_run(task.id, project.id)
    assert run is not None
    run = board.claim_task_run(run.id)
    assert run is not None
    assert board.bind_task_run_session(run.id, session_id="design-run") is not None

    for session_id in ("design-run", "plain-stale"):
        # 两条都是前台 sandbox 会话，唯一区别是前者绑着一个看板 task_run。
        index.create(session_id, session_id, is_headless=False)
        index.update_status(session_id, SessionStatus.RUNNING)
        store.bind(session_id, "http://ba-1:8020")

    assert store.interrupt_stale_local_chats(service_url="http://ba-1:8020") == 1
    assert index.get("plain-stale").status is SessionStatus.INTERRUPTED  # type: ignore[union-attr]
    assert index.get("design-run").status is SessionStatus.RUNNING  # type: ignore[union-attr]

    # run 跑完之后那条 task_run 行还在，但会话变回一条普通的前台会话——用户还能
    # 在工作台里继续聊，那些轮次没有 run，recover_task_runs 也管不着。这时它必须
    # 重新受普通残留结算管，否则重启后永远卡在 running。
    index.update_status("design-run", SessionStatus.RUNNING)
    assert board.mark_task_run_running(run.id) is not None
    assert (
        board.finish_task_run(run.id, state=AgentBoardTaskRunState.SUCCEEDED)
        is not None
    )
    assert store.interrupt_stale_local_chats(service_url="http://ba-1:8020") == 1
    assert index.get("design-run").status is SessionStatus.INTERRUPTED  # type: ignore[union-attr]


def test_interrupt_stale_local_chats_without_routing_owns_unbound_chat(
    tmp_path: Path,
) -> None:
    index = SessionIndex(tmp_path)
    index.create("stale", "stale")
    index.update_status("stale", SessionStatus.RUNNING)

    store = SessionServiceRouteStore(tmp_path / ".sessions.db")

    assert store.interrupt_stale_local_chats(service_url=None) == 1
    assert index.get("stale").status is SessionStatus.INTERRUPTED  # type: ignore[union-attr]


@pytest.mark.asyncio
async def test_session_route_proxy_handles_client_disconnect(
    monkeypatch, tmp_path: Path
) -> None:  # noqa: ANN001
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "http://ba-1:8020")
    store = SessionServiceRouteStore(tmp_path / ".sessions.db")
    store.bind("session-1", "http://ba-2:8020")
    proxy = SessionRouteProxy(store)

    class FakeClient:
        def build_request(self, method: str, target_url: str, **kwargs: Any) -> Any:
            return SimpleNamespace(method=method, target_url=target_url, **kwargs)

        async def send(self, req: Any, *, stream: bool) -> Any:
            assert stream is True
            async for _chunk in req.content:
                pass
            raise AssertionError("request stream should raise ClientDisconnect")

        async def aclose(self) -> None:
            return None

    proxy._client = FakeClient()  # type: ignore[assignment]

    scope = {
        "type": "http",
        "method": "POST",
        "path": "/api/sessions/session-1/messages",
        "query_string": b"",
        "headers": [],
        "server": ("testserver", 80),
        "scheme": "http",
        "client": ("127.0.0.1", 1234),
    }

    async def receive_disconnect() -> dict[str, str]:
        return {"type": "http.disconnect"}

    request = Request(scope, receive=receive_disconnect)

    async def unused_call_next(_request: Request):  # noqa: ANN001
        raise AssertionError("request should be routed to owner")

    response = await proxy.dispatch(request, unused_call_next)
    await proxy.close()

    assert response.status_code == 499
    assert isinstance(response, object)


@pytest.mark.asyncio
@pytest.mark.parametrize("action", ["upload", "checkout"])
async def test_session_route_proxy_streams_request_body(
    monkeypatch,
    tmp_path: Path,
    action: str,
) -> None:  # noqa: ANN001
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "http://ba-1:8020")
    store = SessionServiceRouteStore(tmp_path / ".sessions.db")
    store.bind("session-1", "http://ba-2:8020")
    proxy = SessionRouteProxy(store)
    chunks = [b"chunk-1", b"chunk-2"]
    sent_chunks: list[bytes] = []

    class FakeResponse:
        status_code = 200
        headers: dict[str, str] = {}

        async def aiter_raw(self):  # noqa: ANN202
            yield b"ok"

        async def aclose(self) -> None:
            return None

    class FakeClient:
        def build_request(self, method: str, target_url: str, **kwargs: Any) -> Any:
            return SimpleNamespace(method=method, target_url=target_url, **kwargs)

        async def send(self, req: Any, *, stream: bool) -> FakeResponse:
            assert req.target_url == f"http://ba-2:8020/api/sessions/session-1/{action}"
            assert stream is True
            assert hasattr(req.content, "__aiter__")
            async for chunk in req.content:
                sent_chunks.append(chunk)
            return FakeResponse()

        async def aclose(self) -> None:
            return None

    proxy._client = FakeClient()  # type: ignore[assignment]

    scope = {
        "type": "http",
        "method": "POST",
        "path": f"/api/sessions/session-1/{action}",
        "query_string": b"",
        "headers": [(b"content-type", b"multipart/form-data; boundary=x")],
        "server": ("testserver", 80),
        "scheme": "http",
        "client": ("127.0.0.1", 1234),
    }
    receive_calls = 0

    async def receive() -> dict[str, object]:
        nonlocal receive_calls
        receive_calls += 1
        if receive_calls == 1:
            return {"type": "http.request", "body": chunks[0], "more_body": True}
        if receive_calls == 2:
            return {"type": "http.request", "body": chunks[1], "more_body": False}
        raise AssertionError("request body should only be consumed once")

    request = Request(scope, receive=receive)

    async def unused_call_next(_request: Request):  # noqa: ANN001
        raise AssertionError("request should be routed to owner")

    response = await proxy.dispatch(request, unused_call_next)
    await proxy.close()

    assert response.status_code == 200
    assert [chunk for chunk in sent_chunks if chunk] == chunks

@pytest.mark.asyncio
async def test_console_stop_routes_to_owning_worker(monkeypatch, tmp_path):
    monkeypatch.setenv('BLADE_AGENT_SERVICE_URL','http://127.0.0.1:18020')
    store=SessionServiceRouteStore(tmp_path/'.sessions.db')
    store.bind('running-session','http://127.0.0.1:18024')
    proxy=SessionRouteProxy(store)
    forwarded=[]
    async def forward(request,service_url,session_id):
        forwarded.append((request.method,service_url,session_id))
        return object()
    async def local(_):
        pytest.fail('stop must not execute on the non-owning worker')
    monkeypatch.setattr(proxy,'_proxy',forward)
    request=Request({'type':'http','method':'POST','path':'/api/sessions/running-session/stop','query_string':b'','headers':[],'server':('localhost',80),'scheme':'http'})
    try:
        await proxy.dispatch(request,local)
    finally:
        await proxy.close()
    assert forwarded==[('POST','http://127.0.0.1:18024','running-session')]


@pytest.mark.asyncio
@pytest.mark.parametrize("workers", [1, 2], ids=["8-to-1", "8-to-2"])
async def test_container_shrink_migrates_owner_before_http_and_socket_lookup(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, workers: int,
) -> None:
    from blade_agent.server import socketio_handlers

    primary = "http://127.0.0.1:18020"
    retired = "http://127.0.0.1:18028"
    store = SessionServiceRouteStore(tmp_path / ".sessions.db")
    store.bind("retired", retired)
    store.bind("live", primary)
    store.bind("external", "http://ba-2:8020")
    store.bind("path", "http://127.0.0.1:18028/other")
    peer = SessionServiceRouteStore(tmp_path / ".sessions.db")
    assert peer.target_for_session("retired").service_url == retired
    monkeypatch.setenv("BLADE_AGENT_INTERNAL_PORT", "18020")
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", str(workers))
    if workers > 1:
        monkeypatch.setenv("BLADE_AGENT_IS_DAEMON_WORKER", "1")
    monkeypatch.delenv("BLADE_AGENT_DAEMON_WORKER_URL", raising=False)
    if workers == 1:
        monkeypatch.delenv("BLADE_AGENT_IS_DAEMON_WORKER", raising=False)
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", primary)
    await asyncio.to_thread(store.prepare_container_routes, tmp_path)
    assert store.reconcile_container_routes([primary]) == 0
    assert store.target_for_session("retired").service_url == primary
    assert store.target_for_session("live").service_url == primary
    assert store.target_for_session("external").service_url == "http://ba-2:8020"
    assert store.target_for_session("path").service_url.endswith("/other")
    assert store.target_for_session("unbound") is None
    if workers > 1:
        monkeypatch.delenv("BLADE_AGENT_IS_DAEMON_WORKER")
        monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://127.0.0.1:18019")
        await asyncio.to_thread(peer.prepare_container_routes, tmp_path)
        assert peer.target_for_session("retired").service_url == primary
    monkeypatch.setattr(socketio_handlers, "get_session_service_route_store", lambda: store)
    assert await socketio_handlers._is_session_owned_by_current_service("retired") == (True, primary)
    proxy = SessionRouteProxy(store)
    request = Request({"type": "http", "method": "GET", "path": "/api/sessions/retired", "query_string": b"", "headers": []})
    try:
        assert await proxy.proxy_if_remote(request, "retired") is None
    finally:
        await proxy.close()


def test_container_reconciliation_keeps_live_owners_on_expand(tmp_path: Path) -> None:
    store = SessionServiceRouteStore(tmp_path / ".sessions.db")
    store.bind("live", "http://127.0.0.1:18022")
    assert store.reconcile_container_routes(["http://127.0.0.1:18020", "http://127.0.0.1:18022", "http://127.0.0.1:18024"]) == 0
    assert store.target_for_session("live").service_url.endswith(":18022")


def test_direct_deployment_does_not_reconcile_loopback_owner(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    monkeypatch.delenv("BLADE_AGENT_PYTHON_WORKERS", raising=False)
    store = SessionServiceRouteStore(tmp_path / ".sessions.db")
    store.bind("other", "http://127.0.0.1:18028")
    store.prepare_container_routes(tmp_path)
    assert store.target_for_session("other").service_url.endswith(":18028")
