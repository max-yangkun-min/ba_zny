from __future__ import annotations

import asyncio
import json
import os
import subprocess
import shutil
from pathlib import Path
from typing import Any

import pytest
import socketio

from blade_agent.core.events import Event
from blade_agent.server.bridge import SocketBridge
from blade_agent.server import socketio_handlers
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_engine, get_user_db
from tests._helpers.history import bind_offline_history
from blade_agent.server import deps as deps_module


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
            return {
                "status": "ok",
                "session_id": session_id,
                "revision": 1,
                "items": [],
            }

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
async def test_http_owner_stop_does_not_wait_for_send_and_disconnect_releases_owner():
    from blade_agent.server.socketio_bridge import encode
    from blade_agent.server.session_access import SessionAccessHost
    from blade_agent.server.socket_session_route_proxy import SocketSessionRouteProxy

    started, stopped = asyncio.Event(), asyncio.Event()
    calls = []

    class Business:
        async def get_session(self, sid):
            return {
                "user_id": "alice",
                "auth_token": "private",
                "access_host": SessionAccessHost("https", "example.com", 443),
            }

        async def request(self, worker, op, body, timeout=30):
            json.dumps(body)  # The real HTTP boundary must accept initialized metadata.
            calls.append((worker, op, body))
            if op == "attach":
                return {"generation": "one"}
            if op == "begin":
                if body["event"] == "chat:send":
                    started.set()
                if body["event"] == "chat:stop":
                    stopped.set()
                return {"accepted": True}
            if op == "result":
                event = next(
                    b["event"]
                    for _, o, b in calls
                    if o == "begin" and b["request_id"] == body["request_id"]
                )
                if event == "chat:send":
                    await stopped.wait()
                return encode([{"ok": True}])
            return encode([])

    proxy = SocketSessionRouteProxy()
    args = dict(
        sio=Business(),
        sid="browser",
        payload={"session_id": "session01"},
        session_id="session01",
        service_url="http://owner",
    )
    send = asyncio.create_task(proxy.chat_send(**args))
    await asyncio.wait_for(started.wait(), 1)
    await asyncio.wait_for(proxy.chat_stop(**args), 1)
    assert await asyncio.wait_for(send, 1) == {"ok": True}
    await proxy.disconnect("browser")
    assert calls[-1][2]["event"] == "disconnect"
    assert all(b.get("sid", "browser") == "browser" for _, _, b in calls)


@pytest.mark.asyncio
async def test_http_owner_uncertain_send_is_not_replayed():
    import httpx
    from blade_agent.server.socket_session_route_proxy import (
        SocketSessionRouteProxy,
        SessionRouteError,
    )

    calls = []

    class Business:
        async def get_session(self, sid):
            return {"user_id": "alice"}

        async def request(self, worker, op, body, timeout=30):
            calls.append(op)
            if op == "attach":
                return {}
            if op == "begin":
                return {"accepted": True}
            raise httpx.ReadTimeout("result lost")

    proxy = SocketSessionRouteProxy()
    with pytest.raises(SessionRouteError):
        await proxy.chat_stop(
            sio=Business(),
            sid="browser",
            payload={},
            session_id="session01",
            service_url="http://owner",
        )
    assert calls == ["attach", "begin", "result"]


def _prepare_parity_history(
    workspace: Path,
    skills: Path,
    *,
    user_id: str,
    session_id: str,
    intent: str,
    entries: list[dict[str, Any]],
) -> tuple[Any, str, Any]:
    """Write real fixture JSONL without requiring a live runner service.

    Only input construction uses the explicit test writer. The Go REST handler,
    local/routed SocketBridge and SDK still project this same on-disk history.
    Async tests run this synchronous setup in a worker thread.
    """
    workspace.mkdir()
    skills.mkdir()
    create_app(workspace=workspace)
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
def test_turns_locate_window_matches_python_handler(tmp_path: Path) -> None:
    """Go 的定位窗口必须与 Python handler 逐字段一致（#2865）。

    定位的切片与 404/409/400 校验从 Python 搬进了 Go。搬移最容易出的错是「看起来
    能用」但边界不同：limit 被误加上、next_before 取了别的轮、错误码拼错。这里对同一个
    真实会话快照分别跑两侧 handler，直接比响应体。

    Python 迁移前输出已冻结为 turns_locate.json，避免删除路由后失去行为参照。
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
    frozen_pages = json.loads(
        (
            Path(__file__).resolve().parents[1]
            / "ba/internal/server/testdata/turns_locate.json"
        ).read_text(encoding="utf-8")
    )
    for index in range(8):
        role = "user" if index % 2 == 0 else "assistant"
        entry = {
            "id": f"turn-{index}",
            "timestamp": frozen_pages["all"]["turns"][index]["started_at"],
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
        workspace,
        skills,
        user_id=user_id,
        session_id="turns-parity-session",
        intent="turns parity",
        entries=entries,
    )

    turn_ids = [turn["turn_id"] for turn in frozen_pages["all"]["turns"]]
    assert len(turn_ids) >= 4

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

        expected = json.loads(
            (repo_root / "ba/internal/server/testdata/turns_locate.json").read_text(
                encoding="utf-8"
            )
        )[name]

        assert go_page == expected, f"{name}: Go 与 Python 响应不一致"

        if name == "locate":
            # 锚点之后的全部轮都在窗口里，而不是只到 limit。
            assert [turn["turn_id"] for turn in go_page["turns"]] == turn_ids[1:]
            assert go_page["next_before"] == anchor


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

    forwarded: list[tuple[str, dict[str, Any], str]] = []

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
        bridge.on_event(
            Event(
                type="context:entry",
                session_id=session_id,
                payload={"loop_name": "root", "entry": {**entry, "id": entry["id"]}},
            )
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
    bridge.on_event(
        Event(
            type="context:entry",
            session_id=session_id,
            payload={
                "loop_name": "root",
                "entry": {**rest_history[2], "id": rest_history[2]["id"]},
            },
        )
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
    from blade_agent.server.socketio_bridge import BusinessSocket, decode

    transport = BusinessSocket()

    async def capture(record):
        args = decode(record["args"])
        forwarded.append((record["event"], args[0], record["to"]))

    transport.append = capture
    try:
        for envelope in artifact_batches:
            await transport.emit("turn:events", envelope, to="sid-1")
    finally:
        await transport.client.aclose()
    assert forwarded == [
        ("turn:events", envelope, "sid-1") for envelope in artifact_batches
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

