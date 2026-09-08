from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from starlette.requests import Request

from blade_agent.host.agent_board.models import AgentBoardTaskRunState, AgentBoardTaskStatus
from blade_agent.host.agent_board.store import AgentBoardStore
from blade_agent.host.sessions import SessionIndex, SessionStatus
from blade_agent.host.sessions.runtime_index import SessionRuntimeIndex
from blade_agent.server.session_route_proxy import SessionRouteProxy
from blade_agent.server.session_service_routes import (
    SessionServiceRouteStore,
    current_service_url_from_env,
    extract_session_id_from_path,
)


def test_extract_session_id_from_path() -> None:
    assert extract_session_id_from_path("/api/sessions/abc123") == "abc123"
    assert extract_session_id_from_path("/api/sessions/abc123/files/a.txt") == "abc123"
    assert extract_session_id_from_path("/api/browser-extension/sessions/abc123/send") == "abc123"
    assert extract_session_id_from_path("/api/browser-extension/sessions/abc123/stop") == "abc123"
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

    async def fake_proxy(
        request: Request, service_url: str, session_id: str
    ) -> object:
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

    assert store.interrupt_stale_local_chats(
        service_url="http://ba-1:8020",
        active_session_ids={"local-active"},
    ) == 1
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
    assert store.interrupt_stale_local_chats(
        service_url="http://ba-1:8020",
        active_session_ids={"local-active"},
    ) == 0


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
        board.finish_task_run(run.id, state=AgentBoardTaskRunState.SUCCEEDED) is not None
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
async def test_session_route_proxy_handles_client_disconnect(monkeypatch, tmp_path: Path) -> None:  # noqa: ANN001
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
async def test_session_route_proxy_streams_request_body(
    monkeypatch,
    tmp_path: Path,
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
        "path": "/api/sessions/session-1/upload",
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
