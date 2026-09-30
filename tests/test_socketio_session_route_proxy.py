from __future__ import annotations

import asyncio
import json
import os
import shutil
import subprocess
import time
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
from tests._helpers.history import bind_offline_history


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
    async def owned_remotely(_session_id: str) -> tuple[bool, str]:
        return False, "http://localhost:8022"

    monkeypatch.setattr(
        socketio_handlers,
        "_is_session_owned_by_current_service",
        owned_remotely,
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
@pytest.mark.parametrize("ack_timeout", [False, True], ids=["received", "timeout"])
async def test_route_proxy_relays_browser_ack_for_first_token_frame(
    monkeypatch: pytest.MonkeyPatch, ack_timeout: bool,
) -> None:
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

    if ack_timeout:
        monkeypatch.setattr(socket_session_route_proxy, "_ROUTED_DELIVERY_ACK_TIMEOUT", 0)
    upstream_handler = handlers["turn:events"]
    forwarding = asyncio.create_task(upstream_handler(payload))
    await asyncio.sleep(0)

    assert not forwarding.done()
    assert len(browser_callbacks) == 1
    browser_ack = browser_callbacks[0]
    assert callable(browser_ack)
    if ack_timeout:
        result = await forwarding
        assert result == {"delivered": False}
        browser_ack()  # A late browser ACK must not mutate a cancelled future.
        bridge = SocketBridge(FakeSio(), "session01")  # type: ignore[arg-type]
        record = []
        monkeypatch.setattr(bridge, "_record_first_token_delivery", lambda *args: record.append(args))
        callback = bridge._delivery_acknowledgement([("root", "turn-1", 123, 0)])
        callback(result)
        assert record == []
        callback()
        callback()
        assert len(record) == 1
        return
    browser_ack()
    assert await forwarding is None


def _prepare_parity_history(
    workspace: Path, skills: Path, *, user_id: str, session_id: str,
    intent: str, entries: list[dict[str, Any]],
) -> tuple[Any, str, Any]:
    """Write real fixture JSONL without requiring a live runner service.

    Only input construction uses the explicit test writer. The Go REST handler,
    local/routed SocketBridge and SDK still project this same on-disk history.
    Async tests run this synchronous setup in a worker thread.
    """
    workspace.mkdir()
    skills.mkdir()
    create_app(workspace=workspace, skills_path=skills)
    engine = get_engine()
    bind_offline_history(engine.session_manager)
    get_user_db().ensure_casdoor_user(user_id, user_id)
    session_id = engine.create_session(intent, session_id=session_id, user_id=user_id)
    history_store = engine.session_manager.history_store(session_id)
    for entry in entries:
        history_store.append(entry)
    return engine, session_id, history_store


@pytest.mark.process
@pytest.mark.usefixtures("offline_model_metadata")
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
    user_id = "context-parity-user"
    engine, session_id, _ = await asyncio.to_thread(
        _prepare_parity_history, workspace, skills, user_id=user_id,
        session_id="context-parity-session", intent="context parity",
        entries=_context_parity_entries(),
    )

    # Keep the Python payload as a compatibility oracle for the generated
    # fixture, then replace it with the response from the migrated Go handler.
    expected_history = await asyncio.to_thread(engine.get_messages, session_id)
    go_history_path = tmp_path / "go-messages.json"
    repo_root = Path(__file__).resolve().parents[1]
    go_result = await asyncio.to_thread(
        subprocess.run,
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

    sdk_result = await asyncio.to_thread(
        subprocess.run,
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


# Executes the real Go endpoint in subprocesses, including cold compilation.
@pytest.mark.process
@pytest.mark.usefixtures("offline_model_metadata")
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
    user_id = "turns-parity-user"
    # 一串联的根循环发言，保证投影里有多轮可以定位。
    # 引用只属于用户发言：缺失/null 都投影为 null，显式 [] 保持为空列表。
    # 同时在 assistant 原始消息放同名字段，确保两种实现都不会把它当作用户引用。
    asset_refs = [{"topic_id": "topic-parity", "path": "reports/季度总结.txt"}]
    entries = []
    parent = ""
    for index in range(8):
        role = "user" if index % 2 == 0 else "assistant"
        entry = {
            "id": f"turn-{index}",
            "parent_id": parent,
            "kind": "message",
            "loop_name": "root",
            "message": {"role": role, "content": f"消息 {index}"},
        }
        if index in (1, 6):
            entry["message"]["topic_asset_refs"] = asset_refs
        elif index in (2, 3):
            entry["message"]["topic_asset_refs"] = None
        elif index in (4, 5):
            entry["message"]["topic_asset_refs"] = []
        entries.append(entry)
        parent = entry["id"]
    _, session_id, history_store = _prepare_parity_history(
        workspace, skills, user_id=user_id,
        session_id="turns-parity-session", intent="turns parity", entries=entries,
    )

    projected = ProjectionBuilder().from_history(history_store)
    assert [(turn.role, turn.topic_asset_refs) for turn in projected] == [
        ("user", None),
        ("assistant", None),
        ("user", None),
        ("assistant", None),
        ("user", []),
        ("assistant", None),
        ("user", asset_refs),
        ("assistant", None),
    ]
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
                send_started.set()
                await release_send.wait()
                call_order.append("send")
                return {"status": "accepted"}
            assert event == "chat:stop"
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


class _FakeRouteClient:
    """可编程的上游连接：连接状态、调用结果都由测试指定。"""

    def __init__(
        self,
        *,
        connected: bool = True,
        result: Any = None,
        call_error: BaseException | None = None,
        connect_error: BaseException | None = None,
        reject_namespace: bool = False,
    ) -> None:
        self.connected = connected
        self.result = {"status": "accepted"} if result is None else result
        self.call_error = call_error
        self.connect_error = connect_error
        #: 模拟 python-socketio：namespace 被拒时先回调 connect_error 再报错。
        self.reject_namespace = reject_namespace
        #: 拒绝时带上的 payload（如 AuthRefreshBusy 的 code=auth_busy）。
        self.reject_payload: Any = None
        #: 真实 client 在 raise 前会先 disconnect()，failed_namespaces 已经清空；
        #: 保留这个字段是为了订住"不再依赖事后读它"。
        self.failed_namespaces: list[str] = []
        self.calls: list[tuple[str, Any]] = []
        self.call_timeouts: list[int] = []
        self.handlers: dict[str, Any] = {}
        self.disconnect_count = 0
        self.connect_count = 0

    def on(self, event: str, handler: Any) -> None:
        self.handlers[event] = handler

    async def connect(self, service_url: str, **_kwargs: Any) -> None:
        self.service_url = service_url
        self.connect_count += 1
        error, self.connect_error = self.connect_error, None
        if self.reject_namespace:
            handler = self.handlers.get("connect_error")
            if handler is not None:
                if self.reject_payload is None:
                    handler("/")
                else:
                    handler(self.reject_payload)
        if error is not None:
            # 真实 client 会先 disconnect 再抛，failed_namespaces 同时被丢掉。
            self.failed_namespaces = []
            raise error
        self.connected = True

    async def call(self, event: str, payload: Any, *, timeout: int) -> Any:
        # timeout 现在按调用方剩余预算封顶（订阅只有 5 秒），所以记下来而不是
        # 硬断言 30；需要断言上限的用例自己查 self.call_timeouts。
        self.call_timeouts.append(timeout)
        self.calls.append((event, payload))
        if self.call_error is not None:
            raise self.call_error
        return self.result

    async def disconnect(self) -> None:
        self.disconnect_count += 1
        self.connected = False


class _FakeSio:
    def __init__(
        self,
        sessions: dict[str, dict[str, Any]] | None = None,
        *,
        connected: bool = True,
    ) -> None:
        self.sessions = (
            {"sid-1": {"auth_token": "token-1"}} if sessions is None else sessions
        )
        self.connected = connected
        self.manager = SimpleNamespace(is_connected=lambda *_args: self.connected)
        self.emitted: list[tuple[str, Any, str]] = []

    async def get_session(self, sid: str) -> dict[str, Any]:
        if sid not in self.sessions:
            raise KeyError(sid)
        return self.sessions[sid]

    async def emit(self, event: str, data: Any, *, to: str, callback: Any = None) -> None:
        del callback
        self.emitted.append((event, data, to))


def _route(
    client: Any,
    *,
    sid: str = "sid-1",
    session_id: str = "session01",
    service_url: str = "http://ba-2:8020",
    subscribed: bool = True,
) -> Any:
    return socket_session_route_proxy._RouteClient(  # noqa: SLF001
        sid=sid,
        session_id=session_id,
        service_url=service_url,
        client=client,
        subscribed=subscribed,
    )


@pytest.mark.asyncio
async def test_closed_browser_socket_is_reported_as_socket_closed() -> None:
    """③ 浏览器已经断开要能和"owner 不可用"分开。"""
    proxy = socket_session_route_proxy.SocketSessionRouteProxy()

    with pytest.raises(socket_session_route_proxy.SessionRouteError) as failure:
        await proxy.subscribe(
            sio=_FakeSio(sessions={}),  # type: ignore[arg-type]
            sid="sid-1",
            payload={"session_id": "session01"},
            session_id="session01",
            service_url="http://ba-2:8020",
        )

    assert socket_session_route_proxy.is_route_socket_closed(failure.value)
    assert proxy._routes == {}  # noqa: SLF001
    assert proxy._connecting == {}  # noqa: SLF001


def test_route_failure_reasons_are_distinguishable() -> None:
    """③ 四类原因在 ack 与日志里必须能分辨，认不出的才回落到通用文案。"""
    replies = {
        "timeout": socket_session_route_proxy.route_failure_reply(
            socket_session_route_proxy._call_failure(  # noqa: SLF001
                socketio.exceptions.TimeoutError()
            )
        ),
        "unreachable": socket_session_route_proxy.route_failure_reply(
            socket_session_route_proxy.SessionRouteError(
                socket_session_route_proxy.REASON_OWNER_UNREACHABLE, "no route"
            )
        ),
        "missing_token": socket_session_route_proxy.route_failure_reply(
            socket_session_route_proxy.SessionRouteError(
                socket_session_route_proxy.REASON_MISSING_AUTH_TOKEN, "no token"
            )
        ),
        "broken": socket_session_route_proxy.route_failure_reply(
            socket_session_route_proxy._call_failure(  # noqa: SLF001
                socketio.exceptions.BadNamespaceError("/ is not a connected namespace")
            )
        ),
        "socket_closed": socket_session_route_proxy.route_failure_reply(
            socket_session_route_proxy.SessionRouteError(
                socket_session_route_proxy.REASON_SOCKET_CLOSED, "gone"
            )
        ),
        "unexpected": socket_session_route_proxy.route_failure_reply(RuntimeError("boom")),
    }

    assert [reply.get("code") for reply in replies.values()] == [
        "owner_timeout",
        "owner_unreachable",
        "missing_auth_token",
        "route_broken",
        "socket_closed",
        None,
    ]
    messages = [reply["message"] for reply in replies.values()]
    assert len(set(messages)) == len(messages)
    assert (
        replies["unexpected"]["message"]
        == socket_session_route_proxy._GENERIC_UNAVAILABLE_MESSAGE  # noqa: SLF001
    )
    # 面向非技术用户的可见文案：不能出现 owner / connection / credentials 这类排障术语。
    for reply in replies.values():
        assert not any(
            term in reply["message"].lower()
            for term in ("session owner", "connect", "credential", "namespace")
        )
    assert socket_session_route_proxy.is_route_socket_closed(
        socket_session_route_proxy.SessionRouteError(
            socket_session_route_proxy.REASON_SOCKET_CLOSED, "gone"
        )
    )


def test_connect_failure_separates_unreachable_from_rejected() -> None:
    """只靠 `namespace_rejected` 区分拒绝与不可达，不再事后读 client 字段。

    python-socketio 的 connect() 在 raise 前会先 disconnect()，那会清空
    failed_namespaces；事后读它永远为空，namespace 拒绝会被错归成
    owner_unreachable（于是不该重试的失败被重试，用户拿到 "请稍后重试" 而不是
    "无法打开，请联系管理员"）。所以拒绝标记必须在连接期间由 connect_error
    捕获，这里钉的就是这个入参语义。
    """
    connect_error = socketio.exceptions.ConnectionError(
        "One or more namespaces failed to connect: /"
    )

    unreachable = socket_session_route_proxy._connect_failure(  # noqa: SLF001
        socketio.exceptions.ConnectionError("Cannot connect to host ba-2:8020"),
        rejected_payload=None,
    )
    assert unreachable is not None
    assert unreachable.reason == socket_session_route_proxy.REASON_OWNER_UNREACHABLE

    # 空的 payload 也是拒绝：owner 回了 connect_error，只是没带 data。
    rejected = socket_session_route_proxy._connect_failure(  # noqa: SLF001
        connect_error, rejected_payload={}
    )
    assert rejected is not None
    assert rejected.reason == socket_session_route_proxy.REASON_OWNER_REJECTED

    # auth_busy（429）是"刚重启、稍后就好"的暂时状态，不是永久拒绝。
    busy = socket_session_route_proxy._connect_failure(  # noqa: SLF001
        connect_error,
        rejected_payload={"code": "auth_busy", "status": 429, "retry_after": 1},
    )
    assert busy is not None
    assert busy.reason == socket_session_route_proxy.REASON_OWNER_BUSY
    assert socket_session_route_proxy._retryable_route_failure(busy)

    # 认不出的异常不归路由层处理。
    assert (
        socket_session_route_proxy._connect_failure(  # noqa: SLF001
            RuntimeError("unexpected"), rejected_payload=None
        )
        is None
    )


@pytest.mark.asyncio
async def test_auth_busy_rejection_is_transient_not_permanent(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """owner 回 429 auth_busy 时是"稍后重试"，不能说成"请联系管理员"。

    AuthRefreshBusy 的 socketio_error() 会带 code=auth_busy/status=429/retry_after；
    如果只记"被拒了"这一个布尔值，这种临时状态会被归成 owner_rejected——既不重试
    （owner_rejected 不在可重试集合里），又把用户引向找管理员。
    """
    sio = _FakeSio()
    busy_client = _FakeRouteClient(
        connect_error=socketio.exceptions.ConnectionError(
            "One or more namespaces failed to connect: /"
        ),
        reject_namespace=True,
    )
    busy_client.reject_payload = {"code": "auth_busy", "status": 429, "retry_after": 1}
    healthy = _FakeRouteClient()
    clients = [busy_client, healthy]
    monkeypatch.setattr(
        socket_session_route_proxy.socketio, "AsyncSocket", None, raising=False
    )
    monkeypatch.setattr(
        socket_session_route_proxy.socketio, "AsyncClient", lambda **_: clients.pop(0)
    )
    proxy = socket_session_route_proxy.SocketSessionRouteProxy()

    # owner_busy 在可重试集合里，所以这一轮会重连一次并成功。
    waits: list[float] = []
    real_sleep = socket_session_route_proxy.asyncio.sleep

    async def record_sleep(seconds: float) -> None:
        waits.append(seconds)
        await real_sleep(0)

    monkeypatch.setattr(socket_session_route_proxy.asyncio, "sleep", record_sleep)

    result = await proxy.chat_send(
        sio=sio,  # type: ignore[arg-type]
        sid="sid-1",
        payload={"session_id": "session01", "message": "hello"},
        session_id="session01",
        service_url="http://ba-2:8020",
    )

    assert result == {"status": "accepted"}
    assert busy_client.connect_count == 1
    assert healthy.connect_count == 1
    # 按 owner 告知的 retry_after 等待，而不是立刻重试：立即重试会落在同一个
    # 容量窗口里再次被拒，两次尝试都白费。
    assert waits == [1.0], waits


@pytest.mark.asyncio
async def test_permanent_rejection_is_not_retried(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """没有 auth_busy 的拒绝是永久拒绝：不重试，直接把原因交给调用方。"""
    sio = _FakeSio()
    rejected_client = _FakeRouteClient(
        connect_error=socketio.exceptions.ConnectionError(
            "One or more namespaces failed to connect: /"
        ),
        reject_namespace=True,
    )
    monkeypatch.setattr(
        socket_session_route_proxy.socketio, "AsyncClient", lambda **_: rejected_client
    )
    proxy = socket_session_route_proxy.SocketSessionRouteProxy()

    with pytest.raises(socket_session_route_proxy.SessionRouteError) as failure:
        await proxy.chat_send(
            sio=sio,  # type: ignore[arg-type]
            sid="sid-1",
            payload={"session_id": "session01", "message": "hello"},
            session_id="session01",
            service_url="http://ba-2:8020",
        )

    assert failure.value.reason == socket_session_route_proxy.REASON_OWNER_REJECTED
    assert rejected_client.connect_count == 1


@pytest.mark.asyncio
async def test_substeps_share_one_deadline(monkeypatch: pytest.MonkeyPatch) -> None:
    """子步骤共用同一个 deadline：建连花掉的时间必须在后面体现出来。

    如果每个子步骤各预取一次满额超时，10 秒预算的队列请求最坏能跑 30 秒
    （建连 + 订阅 + 调用各 10 秒），远超 SDK 丢弃 ack 的时刻。改用可控时钟：
    建连吃 3 秒，后面的订阅与 owner 调用只能拿到剩下的 7 秒。
    """
    sio = _FakeSio(sessions={"sid-1": {"auth_token": "token-1"}})
    client = _FakeRouteClient()
    monkeypatch.setattr(
        socket_session_route_proxy.socketio, "AsyncClient", lambda **_: client
    )
    proxy = socket_session_route_proxy.SocketSessionRouteProxy()

    now = {"value": 1000.0}
    real_monotonic = time.monotonic

    def fake_monotonic() -> float:
        return now["value"]

    monkeypatch.setattr(socket_session_route_proxy.time, "monotonic", fake_monotonic)

    real_connect = client.connect

    async def connect_that_spends_time(service_url: str, **kwargs: Any) -> None:
        # 模拟建连花掉 3 秒（队列预算 10 秒）。
        now["value"] += 3.0
        await real_connect(service_url, **kwargs)

    monkeypatch.setattr(client, "connect", connect_that_spends_time)

    await proxy.queue_command(
        sio=sio,  # type: ignore[arg-type]
        sid="sid-1",
        event="chat:queue:cancel",
        payload={"session_id": "session01"},
        session_id="session01",
        service_url="http://ba-2:8020",
    )

    # 队列预算 10 秒、建连已花 3 秒，后面两步必须 <= 7 秒而不是重新拿 10 秒。
    assert client.call_timeouts, client.calls
    assert all(timeout <= 7 for timeout in client.call_timeouts), client.call_timeouts
    # 时钟没被 asyncio 内部复用，恢复后不影响其他用例。
    monkeypatch.setattr(socket_session_route_proxy.time, "monotonic", real_monotonic)


@pytest.mark.asyncio
async def test_connect_attempt_stays_within_caller_budget(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """单次建连不得等超调用方愿意等的时长，否则重试永远来不及。

    session:subscribe 的 SDK 只等 5 秒，而默认 wait_timeout 是 10 秒；不封顶的话
    首次尝试就把预算花光，重试变成不可能（服务端还会在客户端早已报失败并丢弃 ack
    之后才完成订阅）。封顶后两次尝试都装得进预算。
    """
    sio = _FakeSio()
    seen_timeouts: list[int] = []

    class _TimedClient(_FakeRouteClient):
        async def connect(self, service_url: str, **kwargs: Any) -> None:
            seen_timeouts.append(kwargs.get("wait_timeout"))
            await super().connect(service_url, **kwargs)

    flaky = _TimedClient(
        connect_error=socketio.exceptions.ConnectionError("Cannot connect to host")
    )
    healthy = _TimedClient()
    clients = [flaky, healthy]
    monkeypatch.setattr(
        socket_session_route_proxy.socketio, "AsyncClient", lambda **_: clients.pop(0)
    )
    proxy = socket_session_route_proxy.SocketSessionRouteProxy()

    result = await proxy.subscribe(
        sio=sio,  # type: ignore[arg-type]
        sid="sid-1",
        payload={"session_id": "session01"},
        session_id="session01",
        service_url="http://ba-2:8020",
    )

    assert result == {"status": "accepted"}
    # 两次尝试都发起了，且每次的 wait_timeout 都没有超过订阅的 5 秒预算。
    assert len(seen_timeouts) == 2
    assert all(0 < timeout <= 5 for timeout in seen_timeouts), seen_timeouts
    # 不只建连：订阅调用（session:subscribe）本身也受同一个预算约束，否则服务端
    # 仍可能在客户端早已报失败、丢弃 ack 之后才把订阅改掉。这里断言的正是"被
    # 封顶到 5 秒"，而不是沿用默认的 30。
    assert healthy.calls and healthy.calls[0][0] == "session:subscribe", healthy.calls
    assert healthy.call_timeouts[0] <= 5, healthy.call_timeouts

    # chat_send 会先走内部的 _ensure_subscribed_locked 订阅再发命令；那条调用
    # 同样要吃预算，不能写死 30 秒。
    wide_sio = _FakeSio(sessions={"sid-9": {"auth_token": "token-9"}})
    wide = _TimedClient()
    monkeypatch.setattr(
        socket_session_route_proxy.socketio, "AsyncClient", lambda **_: wide
    )
    await proxy.chat_send(
        sio=wide_sio,  # type: ignore[arg-type]
        sid="sid-9",
        payload={"session_id": "session09", "message": "hello"},
        session_id="session09",
        service_url="http://ba-2:8020",
    )
    assert [event for event, _ in wide.calls] == ["session:subscribe", "chat:send"]
    # chat:send 的预算是 30 秒，两次调用都封顶在这个值以内（而不是订阅的 5 秒）。
    assert all(5 < timeout <= 30 for timeout in wide.call_timeouts), wide.call_timeouts

    # 队列命令的预算是 10 秒：它先走的内部订阅也必须封顶到 10 以内，不能写死 30。
    queue_sio = _FakeSio(sessions={"sid-8": {"auth_token": "token-8"}})
    queued = _TimedClient()
    monkeypatch.setattr(
        socket_session_route_proxy.socketio, "AsyncClient", lambda **_: queued
    )
    await proxy.queue_command(
        sio=queue_sio,  # type: ignore[arg-type]
        sid="sid-8",
        event="chat:queue:cancel",
        payload={"session_id": "session08"},
        session_id="session08",
        service_url="http://ba-2:8020",
    )
    assert [event for event, _ in queued.calls] == ["session:subscribe", "chat:queue:cancel"]
    assert all(timeout <= 10 for timeout in queued.call_timeouts), queued.call_timeouts


@pytest.mark.asyncio
async def test_namespace_rejection_survives_connect_cleanup(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """namespace 被拒必须判成 owner_rejected，而不是"连不上"。

    python-socketio 的 connect() 在抛 ConnectionError 前先 disconnect()，
    那会把 failed_namespaces 清空。若靠事后读这个字段判定，只能看到空列表，
    于是拒绝被归成 owner_unreachable——本来不该重试的失败被重试，用户看到的
    也是"请稍后重试"而不是"无法打开，请联系管理员"。这里用会回调
    connect_error 的 fake client 跑完整连接路径。
    """
    sio = _FakeSio()
    rejected_client = _FakeRouteClient(
        connect_error=socketio.exceptions.ConnectionError(
            "One or more namespaces failed to connect: /"
        ),
        reject_namespace=True,
    )
    monkeypatch.setattr(
        socket_session_route_proxy.socketio,
        "AsyncClient",
        lambda **_: rejected_client,
    )
    proxy = socket_session_route_proxy.SocketSessionRouteProxy()

    with pytest.raises(socket_session_route_proxy.SessionRouteError) as failure:
        await proxy.chat_send(
            sio=sio,  # type: ignore[arg-type]
            sid="sid-1",
            payload={"session_id": "session01", "message": "hello"},
            session_id="session01",
            service_url="http://ba-2:8020",
        )

    assert failure.value.reason == socket_session_route_proxy.REASON_OWNER_REJECTED
    # 前提成立：事后读 client 的那个字段确实是空的，说明判定不依赖它。
    assert rejected_client.failed_namespaces == []
    # 拒绝不重试：判成 unreachable 的话会再连一次（reject_namespace 已被消费，
    # 于是"连上了"），用户白等一轮还拿到错的文案。
    assert rejected_client.connect_count == 1


@pytest.mark.asyncio
async def test_broken_route_is_rebuilt_and_retried_once(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """④ 上游被断后一次重试内自愈，不再把失败甩给用户。"""
    sio = _FakeSio()
    broken = _FakeRouteClient(
        call_error=socketio.exceptions.BadNamespaceError("/ is not a connected namespace")
    )
    healthy = _FakeRouteClient()
    clients = [healthy]
    monkeypatch.setattr(
        socket_session_route_proxy.socketio, "AsyncClient", lambda **_: clients.pop(0)
    )
    proxy = socket_session_route_proxy.SocketSessionRouteProxy()
    proxy._routes[("sid-1", "session01")] = _route(broken)  # noqa: SLF001

    result = await proxy.chat_send(
        sio=sio,  # type: ignore[arg-type]
        sid="sid-1",
        payload={"session_id": "session01", "message": "hello"},
        session_id="session01",
        service_url="http://ba-2:8020",
    )

    assert result == {"status": "accepted"}
    assert broken.disconnect_count == 1
    assert [event for event, _ in broken.calls] == ["chat:send"]
    assert [event for event, _ in healthy.calls] == ["session:subscribe", "chat:send"]
    assert clients == []
    assert proxy._routes[("sid-1", "session01")].client is healthy  # noqa: SLF001
    assert proxy._connecting == {}  # noqa: SLF001


@pytest.mark.asyncio
async def test_owner_timeout_is_not_retried(monkeypatch: pytest.MonkeyPatch) -> None:
    """超时不重试：owner 可能已经收到并开始跑，重发会让它跑两遍。"""
    sio = _FakeSio()
    slow = _FakeRouteClient(call_error=socketio.exceptions.TimeoutError())
    created: list[_FakeRouteClient] = []

    def make_client(**_kwargs: Any) -> _FakeRouteClient:
        client = _FakeRouteClient()
        created.append(client)
        return client

    monkeypatch.setattr(socket_session_route_proxy.socketio, "AsyncClient", make_client)
    proxy = socket_session_route_proxy.SocketSessionRouteProxy()
    proxy._routes[("sid-1", "session01")] = _route(slow)  # noqa: SLF001

    with pytest.raises(socket_session_route_proxy.SessionRouteError) as failure:
        await proxy.chat_send(
            sio=sio,  # type: ignore[arg-type]
            sid="sid-1",
            payload={"session_id": "session01", "message": "hello"},
            session_id="session01",
            service_url="http://ba-2:8020",
        )

    assert failure.value.reason == socket_session_route_proxy.REASON_OWNER_TIMEOUT
    assert [event for event, _ in slow.calls] == ["chat:send"]
    assert created == []


@pytest.mark.asyncio
async def test_unreachable_owner_is_retried_once(monkeypatch: pytest.MonkeyPatch) -> None:
    """没建立起来的连接上没有包发出去，重试一次是安全的。"""
    sio = _FakeSio()
    flaky = _FakeRouteClient(
        connect_error=socketio.exceptions.ConnectionError("Cannot connect to host")
    )
    healthy = _FakeRouteClient()
    clients = [flaky, healthy]
    monkeypatch.setattr(
        socket_session_route_proxy.socketio, "AsyncClient", lambda **_: clients.pop(0)
    )
    proxy = socket_session_route_proxy.SocketSessionRouteProxy()

    result = await proxy.subscribe(
        sio=sio,  # type: ignore[arg-type]
        sid="sid-1",
        payload={"session_id": "session01"},
        session_id="session01",
        service_url="http://ba-2:8020",
    )

    assert result == {"status": "accepted"}
    assert flaky.disconnect_count == 1
    assert clients == []
    assert [event for event, _ in healthy.calls] == ["session:subscribe"]
    assert proxy._connecting == {}  # noqa: SLF001


class _GatedRouteClient(_FakeRouteClient):
    """在 call / connect 上等闸门，用来编排两个并发调用方的交错顺序。"""

    def __init__(
        self,
        *,
        call_gate: asyncio.Event | None = None,
        connect_gate: asyncio.Event | None = None,
        **kwargs: Any,
    ) -> None:
        super().__init__(**kwargs)
        self.call_gate = call_gate
        self.connect_gate = connect_gate

    async def connect(self, service_url: str, **kwargs: Any) -> None:
        self.service_url = service_url
        if self.connect_gate is not None:
            await self.connect_gate.wait()
        await super().connect(service_url, **kwargs)

    async def call(self, event: str, payload: Any, *, timeout: int) -> Any:
        if self.call_gate is not None:
            await self.call_gate.wait()
        return await super().call(event, payload, timeout=timeout)


@pytest.mark.asyncio
async def test_drop_failed_route_keeps_the_younger_generation() -> None:
    """① 重试清理按代际判定：只摘自己那一代，不动并发调用换上的新路由。"""
    proxy = socket_session_route_proxy.SocketSessionRouteProxy()
    key = ("sid-1", "session01")
    stale_client = _FakeRouteClient()
    stale = _route(stale_client)
    younger_client = _FakeRouteClient()
    younger = _route(younger_client)
    pending: asyncio.Task[Any] = asyncio.create_task(asyncio.sleep(0))
    proxy._routes[key] = younger  # noqa: SLF001
    proxy._connecting[key] = pending  # noqa: SLF001

    await proxy._drop_failed_route(  # noqa: SLF001
        sid=key[0], session_id=key[1], route=stale
    )

    assert proxy._routes[key] is younger  # noqa: SLF001
    assert proxy._connecting[key] is pending  # noqa: SLF001
    assert not pending.cancelled()
    assert younger_client.disconnect_count == 0
    await pending


@pytest.mark.asyncio
async def test_concurrent_retry_does_not_cancel_the_other_callers_route(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """① 两个调用方共享同一条坏路由时，后重试的那个不能掐掉前一个刚建起的连接。"""
    sio = _FakeSio()
    call_gate = asyncio.Event()
    connect_gate = asyncio.Event()
    broken = _GatedRouteClient(
        call_error=socketio.exceptions.BadNamespaceError(
            "/ is not a connected namespace"
        ),
        call_gate=call_gate,
    )
    healthy = _GatedRouteClient(connect_gate=connect_gate)
    clients = [healthy]
    monkeypatch.setattr(
        socket_session_route_proxy.socketio, "AsyncClient", lambda **_: clients.pop(0)
    )
    proxy = socket_session_route_proxy.SocketSessionRouteProxy()
    proxy._routes[("sid-1", "session01")] = _route(broken)  # noqa: SLF001

    async def send() -> Any:
        return await proxy.chat_send(
            sio=sio,  # type: ignore[arg-type]
            sid="sid-1",
            payload={"session_id": "session01", "message": "hello"},
            session_id="session01",
            service_url="http://ba-2:8020",
        )

    first = asyncio.create_task(send())
    second = asyncio.create_task(send())
    # 等到两个调用方都卡住：一个在 call 闸门上持锁，另一个在锁上排队。
    await asyncio.sleep(0)
    call_gate.set()
    # 放行第一个调用方去重试；它会在新连接的 connect 闸门上停住。
    await asyncio.sleep(0)
    connect_gate.set()
    results = await asyncio.gather(first, second, return_exceptions=True)

    assert results == [{"status": "accepted"}, {"status": "accepted"}]
    assert [event for event, _ in healthy.calls] == [
        "session:subscribe",
        "chat:send",
        "chat:send",
    ]
