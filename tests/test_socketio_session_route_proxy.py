from __future__ import annotations

import asyncio
import json
import os
import shutil
import subprocess
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
import socketio

from blade_agent.core.events import Event
from blade_agent.host.projections import ProjectionBuilder
from blade_agent.host.projections._context import emit_context_entry
from blade_agent.server.app import create_app
from blade_agent.server.bridge import SocketBridge
from blade_agent.server import socketio_handlers
from blade_agent.server import deps as deps_module
from blade_agent.server import socket_session_route_proxy
from blade_agent.server.deps import get_engine, get_user_db
from blade_agent.server.routes import sessions as sessions_routes

from tests.projection_fixtures import event


@pytest.mark.asyncio
async def test_chat_append_proxies_to_session_owner_before_local_enqueue(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    queue_service = deps_module.get_session_message_queue()

    background_sessions: dict[str, object] = {}
    emitted: list[tuple[str, dict[str, object]]] = []
    calls: list[dict[str, object]] = []

    class FakeSocketSessionRouteProxy:
        async def queue_command(
            self,
            *,
            sio: socketio.AsyncServer,
            sid: str,
            event: str,
            payload: dict[str, Any],
            session_id: str,
            service_url: str,
        ) -> dict[str, Any]:
            calls.append(
                {
                    "sid": sid,
                    "event": event,
                    "payload": payload,
                    "session_id": session_id,
                    "service_url": service_url,
                }
            )
            return {"status": "ok", "session_id": session_id, "revision": 1, "items": []}

    monkeypatch.setattr(socketio_handlers, "_require_session_owner", _return_true)
    monkeypatch.setattr(socketio_handlers, "_license_ok", _return_true)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )
    monkeypatch.setattr(
        socketio_handlers,
        "_is_session_owned_by_current_service",
        lambda session_id: (False, "http://localhost:8022"),
    )
    monkeypatch.setattr(
        socketio_handlers,
        "_socket_session_route_proxy",
        FakeSocketSessionRouteProxy(),
    )

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
        callback: object = None,
    ) -> None:
        del to, room, callback
        emitted.append((event, data))

    sio.emit = fake_emit  # type: ignore[method-assign]

    ack = await sio.handlers["/"]["chat:append"](
        "sid-1",
        {"session_id": "session01", "message": "补充说明"},
    )

    assert calls == [
        {
            "sid": "sid-1",
            "event": "chat:append",
            "payload": {"session_id": "session01", "message": "补充说明"},
            "session_id": "session01",
            "service_url": "http://localhost:8022",
        }
    ]
    # 会话不归本实例：没有本地入队、没有本地运行，ack 直接回传 owner 的结果。
    assert background_sessions == {}
    assert queue_service.snapshot("session01").items == []
    assert isinstance(ack, dict) and ack["status"] == "ok"
    assert not any(event == "system:error" for event, _ in emitted)


async def _return_true(*_args: object, **_kwargs: object) -> bool:
    return True


def _context_parity_entries() -> list[dict[str, Any]]:
    """Small input history used as the real session-history oracle below."""
    return [
        {
            "id": "context-100",
            "kind": "context",
            "loop_name": "root",
            "parent_id": None,
            "timestamp": "2026-08-21T08:00:00+00:00",
            "source": {
                "kind": "agent-instructions",
                "form": "instructions",
                "key": "parity-instructions",
                "version": 1,
                "data": {"internal_path": "/workspace/AGENTS.md"},
            },
            "message": {"role": "user", "content": "model-only instructions"},
            "data": {
                "contribution_name": "agent-instructions",
                "order": 100,
                "revision": "sha256:instructions",
                "action": "published",
                "reason": "initial",
                "supersedes_entry_id": None,
                "display": {
                    "title": "项目说明",
                    "summary": "已读取项目说明",
                    "sources": [{"scope": "workspace", "adopted": True}],
                },
            },
        },
        {
            "id": "context-200",
            "kind": "context",
            "loop_name": "root",
            "parent_id": "context-100",
            "timestamp": "2026-08-21T08:00:01+00:00",
            "source": {
                "kind": "skill-catalog",
                "form": "catalog",
                "key": "parity-skills",
                "version": 1,
            },
            "message": {"role": "user", "content": "model-only skill catalog"},
            "data": {
                "contribution_name": "skill-catalog",
                "order": 200,
                "revision": "sha256:skills",
                "action": "retained",
                "reason": "",
                "supersedes_entry_id": None,
                "display": {
                    "title": "可用能力",
                    "summary": "能力保持不变",
                    "sources": [],
                },
            },
        },
        {
            "id": "context-300",
            "kind": "context",
            "loop_name": "root",
            "parent_id": "context-200",
            "timestamp": "2026-08-21T08:00:02+00:00",
            "source": {
                "kind": "runtime-context",
                "form": "snapshot",
                "key": "parity-runtime",
                "version": 1,
            },
            "message": {"role": "user", "content": "model-only runtime snapshot"},
            "data": {
                "contribution_name": "runtime-context",
                "order": 300,
                "revision": "sha256:runtime",
                "action": "removed",
                "reason": "removed",
                "supersedes_entry_id": None,
                "display": {
                    "title": "当前工作环境",
                    "summary": "环境已移除",
                    "sources": [],
                },
            },
        },
        {
            "id": "user-400",
            "kind": "message",
            "loop_name": "root",
            "parent_id": "context-300",
            "timestamp": "2026-08-21T08:00:03+00:00",
            "message": {"role": "user", "content": "继续处理"},
        },
    ]


@pytest.mark.asyncio
async def test_internal_route_proxy_declares_server_identity(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    connected: dict[str, object] = {}

    class FakeClient:
        connected = False

        def on(self, event: str, handler: Any) -> None:
            del event, handler

        async def connect(self, service_url: str, **kwargs: object) -> None:
            connected.update(service_url=service_url, **kwargs)
            self.connected = True

    class FakeSio:
        manager = SimpleNamespace(is_connected=lambda *_args: True)

        async def get_session(self, sid: str) -> dict[str, str]:
            assert sid == "sid-1"
            return {"auth_token": "token-1"}

    fake_client = FakeClient()
    monkeypatch.setattr(
        socket_session_route_proxy.socketio, "AsyncClient", lambda **_: fake_client
    )
    proxy = socket_session_route_proxy.SocketSessionRouteProxy()

    await proxy._ensure_route(  # noqa: SLF001 - 验证内部代理握手身份
        sio=FakeSio(),  # type: ignore[arg-type]
        sid="sid-1",
        session_id="session01",
        service_url="http://ba-2:8020",
    )

    assert connected["auth"] == {
        "token": "token-1",
        "sdk": "blade-server",
        "sdk_version": "development",
    }


@pytest.mark.asyncio
async def test_route_proxy_relays_browser_ack_for_first_token_frame() -> None:
    handlers: dict[str, Any] = {}
    browser_callbacks: list[Any] = []

    class FakeClient:
        def on(self, event: str, handler: Any) -> None:
            handlers[event] = handler

    class FakeSio:
        async def emit(
            self,
            event: str,
            data: dict[str, Any],
            *,
            to: str,
            callback: Any = None,
        ) -> None:
            assert event == "turn:events"
            assert data["session_id"] == "session01"
            assert to == "sid-1"
            browser_callbacks.append(callback)

    route = socket_session_route_proxy._RouteClient(  # noqa: SLF001
        sid="sid-1",
        session_id="session01",
        service_url="http://ba-2:8020",
        client=FakeClient(),  # type: ignore[arg-type]
    )
    proxy = socket_session_route_proxy.SocketSessionRouteProxy()
    proxy._bind_forwarders(FakeSio(), route)  # type: ignore[arg-type]  # noqa: SLF001
    payload = {
        "session_id": "session01",
        "events": [
            {
                "type": "llm:content:delta",
                "payload": {
                    "content": "首 token",
                    "_provider_observed_monotonic_ns": 123,
                },
            }
        ],
    }

    upstream_handler = handlers["turn:events"]
    forwarding = asyncio.create_task(upstream_handler(payload))
    await asyncio.sleep(0)

    assert not forwarding.done()
    assert len(browser_callbacks) == 1
    browser_ack = browser_callbacks[0]
    assert callable(browser_ack)
    browser_ack()
    assert await forwarding is None


@pytest.mark.process
@pytest.mark.asyncio
async def test_routed_context_raw_event_matches_history_projection(
    tmp_path: Path,
) -> None:
    """Go REST, local bridge, and routed bridge share one real projection oracle.

    The read-only messages endpoint is now owned by the Go service (#2215).
    The Go test seam opens this same fixture workspace and runs the real
    ``MessagesHandler`` (including readable-session auth), so this assertion
    cannot pass while the migrated REST serializer diverges from the socket
    history. The final artifact is then consumed by the SDK parity test.
    """
    if shutil.which("pnpm") is None:
        pytest.skip("cross-language parity requires pnpm; CI runs it in validate-web")

    handlers: dict[str, Any] = {}
    subscriptions: list[tuple[str, dict[str, Any], int]] = []
    forwarded: list[tuple[str, dict[str, Any], str]] = []

    class FakeClient:
        connected = True

        def on(self, event_name: str, handler: Any) -> None:
            handlers[event_name] = handler

        async def call(
            self,
            event_name: str,
            payload: dict[str, Any],
            *,
            timeout: int,
        ) -> dict[str, bool]:
            subscriptions.append((event_name, payload, timeout))
            return {"ok": True}

    class FakeSio:
        async def emit(
            self,
            event_name: str,
            payload: dict[str, Any],
            *,
            to: str,
        ) -> None:
            forwarded.append((event_name, payload, to))

    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir()
    skills.mkdir()
    create_app(workspace=workspace, skills_path=skills)
    engine = get_engine()
    user_id = "context-parity-user"
    get_user_db().ensure_casdoor_user(user_id, user_id)
    session_id = engine.create_session(
        "context parity",
        session_id="context-parity-session",
        user_id=user_id,
    )
    history_store = engine.session_manager.history_store(session_id)
    for entry in _context_parity_entries():
        history_store.append(entry)

    # Keep the Python payload as a compatibility oracle for the generated
    # fixture, then replace it with the response from the migrated Go handler.
    expected_history = engine.get_messages(session_id)
    go_history_path = tmp_path / "go-messages.json"
    repo_root = Path(__file__).resolve().parents[1]
    go_result = subprocess.run(
        [
            "go",
            "test",
            "./internal/server",
            "-run",
            "^TestHistoryMessagesFixtureEndpoint$",
            "-count=1",
            "-v",
        ],
        cwd=repo_root / "ba",
        env={
            **os.environ,
            "GOWORK": "off",
            "BLADE_HISTORY_PARITY_WORKSPACE": str(workspace),
            "BLADE_HISTORY_PARITY_SESSION": session_id,
            "BLADE_HISTORY_PARITY_USER": user_id,
            "BLADE_HISTORY_PARITY_OUTPUT": str(go_history_path),
        },
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    assert go_result.returncode == 0, go_result.stdout + "\n" + go_result.stderr
    assert go_history_path.is_file(), go_result.stdout + "\n" + go_result.stderr
    rest_history = json.loads(go_history_path.read_text(encoding="utf-8"))
    assert rest_history == expected_history

    class BatchSocket:
        def __init__(self) -> None:
            self.emitted: list[tuple[str, dict[str, Any], str | None]] = []

        async def emit(
            self,
            event_name: str,
            payload: dict[str, Any],
            room: str | None = None,
        ) -> None:
            self.emitted.append((event_name, payload, room))

    local_socket = BatchSocket()
    bridge = SocketBridge(local_socket, session_id)
    for entry in rest_history[:2]:
        emit_context_entry(
            bridge,
            session_id=session_id,
            entry_id=entry["id"],
            entry=entry,
        )
        if entry["id"] == "context-100":
            bridge.on_event(
                Event(
                    type="workspace:changed",
                    session_id=session_id,
                    payload={"loop_name": "root", "workspace_path": "/workspace"},
                )
            )
    bridge._flush_raw_events()  # noqa: SLF001 - force the production batch boundary
    await asyncio.sleep(0)
    emit_context_entry(
        bridge,
        session_id=session_id,
        entry_id=rest_history[2]["id"],
        entry=rest_history[2],
    )
    bridge.on_event(
        Event(
            type="user:message",
            session_id=session_id,
            payload={
                "loop_name": "root",
                "entry_id": rest_history[3]["id"],
                "display_content": rest_history[3]["message"]["content"],
            },
        )
    )
    bridge._flush_raw_events()  # noqa: SLF001 - force the second production batch
    await asyncio.sleep(0)
    local_batches = [
        payload
        for event_name, payload, room in local_socket.emitted
        if event_name == "turn:events" and room == session_id
    ]
    artifact_path = tmp_path / "context-parity-artifact.json"
    artifact_path.write_text(
        json.dumps(
            {"rest_history": rest_history, "live_batches": local_batches},
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    artifact = json.loads(artifact_path.read_text(encoding="utf-8"))
    artifact_history = artifact["rest_history"]
    artifact_batches = artifact["live_batches"]
    assert artifact_history == rest_history
    assert artifact_batches == local_batches
    client = FakeClient()
    route = socket_session_route_proxy._RouteClient(  # noqa: SLF001
        sid="sid-1",
        session_id=session_id,
        service_url="http://ba-2:8020",
        client=client,  # type: ignore[arg-type]
    )
    proxy = socket_session_route_proxy.SocketSessionRouteProxy()

    proxy._bind_forwarders(FakeSio(), route)  # type: ignore[arg-type]  # noqa: SLF001
    await proxy._ensure_subscribed_locked(route)  # noqa: SLF001
    for envelope in artifact_batches:
        await handlers["turn:events"](envelope)

    assert subscriptions == [
        (
            "session:subscribe",
            {"session_id": session_id, "event_format": "raw"},
            30,
        )
    ]
    assert forwarded == [
        ("turn:events", artifact_batches[0], "sid-1"),
        ("turn:events", artifact_batches[1], "sid-1"),
    ]
    forwarded_context_entries = [
        raw_event["payload"]["entry"]
        for _event_name, payload, _sid in forwarded
        for raw_event in payload["events"]
        if raw_event["type"] == "context:entry"
    ]
    assert [entry["message"] for entry in forwarded_context_entries] == [
        entry["message"] for entry in rest_history[:3]
    ]

    local_builder = ProjectionBuilder()
    routed_builder = ProjectionBuilder()
    local_contexts = []
    routed_contexts = []
    for raw_event in [item for batch in artifact_batches for item in batch["events"]]:
        local = local_builder.on_event(
            event(
                raw_event["type"],
                seconds=raw_event["stream_sequence"],
                payload=raw_event["payload"],
            )
        )
        if (
            local is not None
            and not isinstance(local, list)
            and getattr(local, "kind", None) == "context"
        ):
            local_contexts.append(local)
    for _event_name, payload, _sid in forwarded:
        for raw_event in payload["events"]:
            routed = routed_builder.on_event(
                event(
                    raw_event["type"],
                    seconds=raw_event["stream_sequence"],
                    payload=raw_event["payload"],
                )
            )
            if (
                routed is not None
                and not isinstance(routed, list)
                and getattr(routed, "kind", None) == "context"
            ):
                routed_contexts.append(routed)

    class ArtifactHistory:
        def entries(self, *, branch_tip: str | None = None) -> list[dict[str, Any]]:
            del branch_tip
            return list(artifact_history)

    historical = ProjectionBuilder().from_history(ArtifactHistory())  # type: ignore[arg-type]
    historical_contexts = [turn for turn in historical if turn.kind == "context"]
    assert [turn.context_order for turn in local_contexts] == [100, 200, 300]
    assert [turn.context_order for turn in routed_contexts] == [100, 200, 300]
    assert [turn.model_dump(mode="json") for turn in local_contexts] == [
        turn.model_dump(mode="json") for turn in routed_contexts
    ]

    def context_payload(turn: Any) -> dict[str, Any]:
        payload = turn.model_dump(mode="json")
        payload.pop("sequence", None)
        return payload

    assert [context_payload(turn) for turn in local_contexts] == [
        context_payload(turn) for turn in historical_contexts
    ]

    sdk_result = subprocess.run(
        [
            "pnpm",
            "--dir",
            str(repo_root / "web" / "packages" / "agent-client"),
            "run",
            "test:context-parity",
        ],
        cwd=repo_root,
        env={**os.environ, "BLADE_CONTEXT_PARITY_ARTIFACT": str(artifact_path)},
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    assert sdk_result.returncode == 0, sdk_result.stdout + "\n" + sdk_result.stderr


def test_turns_locate_window_matches_python_handler(tmp_path: Path) -> None:
    """Go 的定位窗口必须与 Python handler 逐字段一致（#2865）。

    定位的切片与 404/409/400 校验从 Python 搬进了 Go。搬移最容易出的错是「看起来
    能用」但边界不同：limit 被误加上、next_before 取了别的轮、错误码拼错。这里对同一个
    真实会话快照分别跑两侧 handler，直接比响应体。

    Python 侧实现保留作为行为参照（直连 uvicorn 的部署仍用它），所以这个对比不是
    一次性转录，而是持续可跑的等价性证据。
    """
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir()
    skills.mkdir()
    create_app(workspace=workspace, skills_path=skills)
    engine = get_engine()
    user_id = "turns-parity-user"
    get_user_db().ensure_casdoor_user(user_id, user_id)
    session_id = engine.create_session(
        "turns parity",
        session_id="turns-parity-session",
        user_id=user_id,
    )
    history_store = engine.session_manager.history_store(session_id)
    # 一串联的根循环发言，保证投影里有多轮可以定位。
    entries = []
    parent = ""
    for index in range(6):
        role = "user" if index % 2 == 0 else "assistant"
        entry = {
            "id": f"turn-{index}",
            "parent_id": parent,
            "kind": "message",
            "loop_name": "root",
            "message": {"role": role, "content": f"消息 {index}"},
        }
        entries.append(entry)
        parent = entry["id"]
    for entry in entries:
        history_store.append(entry)

    projected = ProjectionBuilder().from_history(history_store)
    turn_ids = [turn.turn_id for turn in projected]
    assert len(turn_ids) >= 4, f"用例前提：至少 4 轮，实际 {turn_ids}"

    repo_root = Path(__file__).resolve().parents[1]
    # 定位到中间某一轮：窗口应包含它及其后的全部轮。
    anchor = turn_ids[1]
    cases = {
        "all": "",
        "page": "?limit=2",
        "locate": f"?from_entry_id={anchor}",
        # limit 远小于窗口：定位窗口不吃 limit。
        "locate_ignores_limit": f"?limit=1&from_entry_id={anchor}",
    }

    for name, query in cases.items():
        go_output = tmp_path / f"go-turns-{name}.json"
        go_result = subprocess.run(
            [
                "go",
                "test",
                "./internal/server",
                "-run",
                "^TestHistoryTurnsFixtureEndpoint$",
                "-count=1",
                "-v",
            ],
            cwd=repo_root / "ba",
            env={
                **os.environ,
                "GOWORK": "off",
                "BLADE_HISTORY_PARITY_WORKSPACE": str(workspace),
                "BLADE_HISTORY_PARITY_SESSION": session_id,
                "BLADE_HISTORY_PARITY_USER": user_id,
                "BLADE_HISTORY_PARITY_OUTPUT": str(go_output),
                "BLADE_HISTORY_PARITY_QUERY": query,
            },
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )
        assert go_result.returncode == 0, go_result.stdout + "\n" + go_result.stderr
        assert go_output.is_file(), go_result.stdout + "\n" + go_result.stderr
        go_page = json.loads(go_output.read_text(encoding="utf-8"))

        # 同一份快照上跑 Python handler 作为 oracle。limit 必须与发给 Go 的一致，
        # 否则比的是两个不同请求。
        py_page = sessions_routes.get_session_turns_page(
            session_id,
            limit=2 if name == "page" else 40,
            before=None,
            from_entry_id=anchor if name.startswith("locate") else None,
            user_id=user_id,
        )
        expected = json.loads(py_page.model_dump_json())

        assert go_page == expected, f"{name}: Go 与 Python 响应不一致"

        if name == "locate":
            # 锚点之后的全部轮都在窗口里，而不是只到 limit。
            assert [turn["turn_id"] for turn in go_page["turns"]] == turn_ids[1:]
            assert go_page["next_before"] == anchor


@pytest.mark.asyncio
async def test_proxy_serializes_forwarded_send_before_stop() -> None:
    send_started = asyncio.Event()
    release_send = asyncio.Event()
    call_order: list[str] = []

    class FakeClient:
        connected = True

        async def call(
            self,
            event: str,
            _payload: dict[str, Any],
            *,
            timeout: int,
        ) -> dict[str, str]:
            if event == "chat:send":
                assert timeout == 30
                send_started.set()
                await release_send.wait()
                call_order.append("send")
                return {"status": "accepted"}
            assert event == "chat:stop"
            assert timeout == 30
            call_order.append("stop")
            return {"status": "interrupted"}

    proxy = socket_session_route_proxy.SocketSessionRouteProxy()
    route = socket_session_route_proxy._RouteClient(  # noqa: SLF001
        sid="sid-1",
        session_id="session01",
        service_url="http://ba-2:8020",
        client=FakeClient(),  # type: ignore[arg-type]
        subscribed=True,
    )
    proxy._routes[("sid-1", "session01")] = route  # noqa: SLF001

    send_task = asyncio.create_task(
        proxy.chat_send(
            sio=object(),  # type: ignore[arg-type]
            sid="sid-1",
            payload={"session_id": "session01", "message": "hello"},
            session_id="session01",
            service_url="http://ba-2:8020",
        )
    )
    await asyncio.wait_for(send_started.wait(), timeout=1)
    stop_task = asyncio.create_task(
        proxy.chat_stop(
            sio=object(),  # type: ignore[arg-type]
            sid="sid-1",
            payload={"session_id": "session01"},
            session_id="session01",
            service_url="http://ba-2:8020",
        )
    )
    await asyncio.sleep(0)

    assert call_order == []

    release_send.set()
    assert await send_task == {"status": "accepted"}
    assert await stop_task == {"status": "interrupted"}
    assert call_order == ["send", "stop"]


@pytest.mark.asyncio
@pytest.mark.parametrize("close_during_connect", [False, True], ids=["connected", "connecting"])
async def test_concurrent_route_requests_share_connection_and_cleanup(
    monkeypatch: pytest.MonkeyPatch, close_during_connect: bool,
) -> None:
    started = asyncio.Event()
    release = asyncio.Event()
    clients: list[Any] = []

    class Client:
        connected = False

        def __init__(self, **_kwargs: Any) -> None:
            clients.append(self)

        def on(self, *_args: Any, **_kwargs: Any) -> None:
            pass

        async def connect(self, *_args: Any, **_kwargs: Any) -> None:
            self.connected = True
            started.set()
            await release.wait()

        async def disconnect(self) -> None:
            self.connected = False

    async def token(*_args: Any) -> str:
        return "test-token"

    monkeypatch.setattr(socket_session_route_proxy.socketio, "AsyncClient", Client)
    monkeypatch.setattr(socket_session_route_proxy, "_socket_auth_token", token)
    proxy = socket_session_route_proxy.SocketSessionRouteProxy()
    requests = [asyncio.create_task(proxy._ensure_route(
        sio=SimpleNamespace(manager=SimpleNamespace(is_connected=lambda *_args: True)),
        sid="browser", session_id="session01",
        service_url="http://owner",
    )) for _ in range(3)]
    await asyncio.wait_for(started.wait(), 1)
    # Cancelling one request must not abort the connection shared by the others.
    requests[0].cancel()
    await asyncio.gather(requests[0], return_exceptions=True)
    requests = requests[1:]
    if close_during_connect:
        await proxy.disconnect("browser")
        results = await asyncio.gather(*requests, return_exceptions=True)
        assert all(isinstance(result, asyncio.CancelledError) for result in results)
    else:
        release.set()
        results = await asyncio.gather(*requests)
        assert all(result is results[0] for result in results)
        await proxy.disconnect("browser")
    assert len(clients) == 1
    assert not any(client.connected for client in clients)
    assert not proxy._routes
    assert not proxy._connecting


@pytest.mark.asyncio
async def test_failed_route_retry_and_replacement_leave_other_sessions_connected(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clients: list[Any] = []
    fail = True

    class Client:
        connected = False

        def __init__(self, **_kwargs: Any) -> None:
            clients.append(self)

        def on(self, *_args: Any, **_kwargs: Any) -> None:
            pass

        async def connect(self, *_args: Any, **_kwargs: Any) -> None:
            if fail:
                raise OSError("owner unreachable")
            self.connected = True

        async def disconnect(self) -> None:
            self.connected = False

    async def token(*_args: Any) -> str:
        return "test-token"

    monkeypatch.setattr(socket_session_route_proxy.socketio, "AsyncClient", Client)
    monkeypatch.setattr(socket_session_route_proxy, "_socket_auth_token", token)
    proxy = socket_session_route_proxy.SocketSessionRouteProxy()

    async def ensure(session_id: str, url: str = "http://owner") -> Any:
        return await proxy._ensure_route(
            sio=SimpleNamespace(manager=SimpleNamespace(is_connected=lambda *_args: True)),
            sid="browser", session_id=session_id, service_url=url,
        )

    with pytest.raises(OSError, match="owner unreachable"):
        await ensure("session01")
    fail = False
    first, other = await asyncio.gather(ensure("session01"), ensure("session02"))
    replacement = await ensure("session01", "http://new-owner")
    assert not first.client.connected
    assert other.client.connected
    assert replacement.client.connected
    await proxy.disconnect("browser")
    assert not any(client.connected for client in clients)
