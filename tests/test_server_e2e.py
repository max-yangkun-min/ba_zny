from __future__ import annotations

import asyncio
import contextlib
import json
import os
import socket
import subprocess
from collections import defaultdict
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import httpx
import pytest
import socketio
import uvicorn

from blade_agent_kit import BladeAgentClient
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_background_sessions, get_engine
from blade_agent.host.sessions import SessionStatus
from auth_test_utils import get_current_auth_harness

pytestmark = pytest.mark.e2e


def _socket_auth(token: str) -> dict[str, str]:
    return {"token": token, "sdk": "test-client", "sdk_version": "1"}


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _latest_user_text(messages: list[dict[str, Any]]) -> str:
    for message in reversed(messages):
        if message.get("role") != "user":
            continue
        content = message.get("content", "")
        if isinstance(content, str):
            return content
        if isinstance(content, list):
            return "".join(
                str(item.get("text", ""))
                for item in content
                if isinstance(item, dict) and item.get("type") == "text"
            )
    return ""


def _last_user_index(messages: list[dict[str, Any]]) -> int:
    for index in range(len(messages) - 1, -1, -1):
        if messages[index].get("role") == "user":
            return index
    return -1


class _FakeLLM:
    default_model = "fake-model"

    def prepare_history(
        self,
        messages: list[dict[str, Any]],
        *,
        config: Any = None,
    ) -> list[dict[str, Any]]:
        del config
        return messages

    async def complete(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]] | None = None,
        config: Any = None,
        on_delta: Any = None,
        on_reasoning_delta: Any = None,
        on_tool_call_created: Any = None,
    ) -> dict[str, Any]:
        del tools, config, on_reasoning_delta
        user_text = _latest_user_text(messages)
        user_index = _last_user_index(messages)
        tool_messages = [
            message
            for message in messages[user_index + 1 :]
            if message.get("role") == "tool"
        ]

        if tool_messages:
            if "run bash please" in user_text:
                content = "bash 执行完成"
            elif "read the note" in user_text:
                content = "read 执行完成"
            else:
                content = f"完成: {user_text}"
            if on_delta is not None:
                on_delta({"content": content})
            return {"role": "assistant", "content": content}

        if "run bash please" in user_text:
            arguments = json.dumps(
                {
                    "command": "printf bash-e2e",
                    "cwd": ".",
                    "description": "打印 e2e 测试输出",
                },
                ensure_ascii=False,
            )
            tool_call = {
                "id": "tc-bash",
                "type": "function",
                "function": {"name": "Bash", "arguments": arguments},
            }
            if on_tool_call_created is not None:
                on_tool_call_created(tool_call)
            return {"role": "assistant", "content": "", "tool_calls": [tool_call]}

        if "ask me for confirmation" in user_text:
            arguments = json.dumps(
                {
                    "questions": [
                        {
                            "question": "继续执行吗？",
                            "options": [
                                {"label": "继续", "description": "继续执行后续步骤"},
                                {"label": "停止", "description": "停止当前流程"},
                            ],
                        }
                    ]
                },
                ensure_ascii=False,
            )
            tool_call = {
                "id": "tc-ask",
                "type": "function",
                "function": {"name": "AskUserQuestion", "arguments": arguments},
            }
            if on_tool_call_created is not None:
                on_tool_call_created(tool_call)
            return {"role": "assistant", "content": "", "tool_calls": [tool_call]}

        if "read the note" in user_text:
            arguments = json.dumps(
                {"file_path": "note.txt", "offset": 1, "limit": 20},
                ensure_ascii=False,
            )
            tool_call = {
                "id": "tc-read",
                "type": "function",
                "function": {"name": "Read", "arguments": arguments},
            }
            if on_tool_call_created is not None:
                on_tool_call_created(tool_call)
            return {"role": "assistant", "content": "", "tool_calls": [tool_call]}

        if "please stop" in user_text:
            await asyncio.sleep(5)
            return {"role": "assistant", "content": "不应该到达"}

        if "关于需要确认的问题，用户的回答如下：" in user_text:
            content = "已根据你的回答继续执行"
            if on_delta is not None:
                on_delta({"content": content})
            return {"role": "assistant", "content": content}

        if "say hello" in user_text:
            content = "你好，世界"
        elif "draft a plan" in user_text:
            content = "这是规划阶段输出"
        elif "back to execute" in user_text:
            content = "已恢复执行模式"
        else:
            content = f"回声: {user_text}"
        if on_delta is not None:
            on_delta({"content": content})
        return {"role": "assistant", "content": content}


@contextlib.asynccontextmanager
async def _run_server(tmp_path: Path) -> AsyncIterator[str]:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir()
    skills.mkdir()
    old_skill_env = {
        key: os.environ.get(key)
        for key in ("BLADE_SKILL_PATHS", "SKILLS_PATH", "BLADE_SKILL_DOWNLOAD_CACHE")
    }
    os.environ.pop("BLADE_SKILL_PATHS", None)
    os.environ.pop("SKILLS_PATH", None)
    os.environ.pop("BLADE_SKILL_DOWNLOAD_CACHE", None)
    app = create_app(workspace=workspace)
    engine = get_engine()
    fake_llm = _FakeLLM()
    engine._llm = fake_llm
    engine.chat_orchestrator._llm = fake_llm
    engine.skill_registry.auto_search = lambda *args, **kwargs: []
    engine.chat_orchestrator._skill_registry = engine.skill_registry
    get_background_sessions().clear()

    try:
        port = _free_port()
    except PermissionError as exc:
        pytest.skip(f"local socket bind is not permitted in this environment: {exc}")
    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error")
    server = uvicorn.Server(config)
    task = asyncio.create_task(server.serve())
    try:
        while not server.started:
            await asyncio.sleep(0.05)
        yield f"http://127.0.0.1:{port}"
    finally:
        server.should_exit = True
        await task
        get_background_sessions().clear()
        for key, value in old_skill_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value


async def _register_user(base_url: str, *, username: str = "e2e-user") -> str:
    del base_url
    harness = get_current_auth_harness()
    return harness.issue_token(sub=f"user-{username}", preferred_username=username)


async def _create_session(
    base_url: str,
    token: str,
    intent: str = "",
    *,
    template_id: str | None = None,
) -> str:
    async with httpx.AsyncClient(
        base_url=base_url,
        headers={"Authorization": f"Bearer {token}"},
        timeout=10,
        trust_env=False,
    ) as client:
        payload: dict[str, Any] = {"intent": intent}
        if template_id is not None:
            payload["template_id"] = template_id
        response = await client.post("/api/sessions", json=payload)
        response.raise_for_status()
        return str(response.json()["session_id"])


@pytest.mark.asyncio
async def test_create_session_rejects_unknown_template_id(tmp_path: Path) -> None:
    async with _run_server(tmp_path) as base_url:
        token = await _register_user(base_url, username="entry-type-user")
        async with httpx.AsyncClient(
            base_url=base_url,
            headers={"Authorization": f"Bearer {token}"},
            timeout=10,
            trust_env=False,
        ) as client:
            response = await client.post(
                "/api/sessions",
                json={"intent": "invalid-template-id", "template_id": "skill_editor_unknown"},
            )

        assert response.status_code == 422


@pytest.mark.asyncio
async def test_create_session_with_workspace_id_links_group_workspace(tmp_path: Path) -> None:
    async with _run_server(tmp_path) as base_url:
        token = await _register_user(base_url, username="workspace-id-user")
        async with httpx.AsyncClient(
            base_url=base_url,
            headers={"Authorization": f"Bearer {token}"},
            timeout=10,
            trust_env=False,
        ) as client:
            response = await client.post(
                "/api/sessions",
                json={"intent": "workspace id", "workspace_id": "workspace-1"},
            )
            response.raise_for_status()
            session_id = str(response.json()["session_id"])

        session_workspace = tmp_path / "workspace" / session_id / "workspace"
        group_workspace = tmp_path / "workspace" / "group_workspace" / "workspace-1"
        assert session_workspace.is_symlink()
        assert session_workspace.resolve() == group_workspace.resolve()
        engine = get_engine()
        session = engine.get_session(session_id)
        assert session is not None
        assert getattr(session, "workspace_id", None) == "workspace-1"


@pytest.mark.asyncio
async def test_create_session_rejects_workspace_id_with_persistent(tmp_path: Path) -> None:
    async with _run_server(tmp_path) as base_url:
        token = await _register_user(base_url, username="workspace-persistent-user")
        async with httpx.AsyncClient(
            base_url=base_url,
            headers={"Authorization": f"Bearer {token}"},
            timeout=10,
            trust_env=False,
        ) as client:
            response = await client.post(
                "/api/sessions",
                json={
                    "intent": "workspace persistent",
                    "workspace_id": "workspace-1",
                    "is_persistent": True,
                },
            )

        assert response.status_code == 422
        assert "workspace_id and is_persistent are mutually exclusive" in response.text


@pytest.mark.asyncio
async def test_list_sessions_returns_paginated_payload(tmp_path: Path) -> None:
    async with _run_server(tmp_path) as base_url:
        token = await _register_user(base_url, username="list-sessions-user")
        await _create_session(base_url, token, intent="会话 1")
        await _create_session(base_url, token, intent="会话 2")
        await _create_session(base_url, token, intent="会话 3")

        async with httpx.AsyncClient(
            base_url=base_url,
            headers={"Authorization": f"Bearer {token}"},
            timeout=10,
            trust_env=False,
        ) as client:
            response = await client.get("/api/sessions", params={"limit": 2, "offset": 1})

        assert response.status_code == 200
        payload = response.json()

        assert payload["total"] == 3
        assert payload["limit"] == 2
        assert payload["offset"] == 1
        assert [item["intent"] for item in payload["items"]] == ["会话 2", "会话 1"]

        for item in payload["items"]:
            assert isinstance(item["id"], str)
            assert item["status"] == "created"
            assert isinstance(item["created_at"], str)
            assert isinstance(item["updated_at"], str)
            assert item["plan_summary"] is None
            assert isinstance(item["user_id"], str)
            assert item["solution_id"] == "general_chat"
            assert "template_id" not in item


@pytest.mark.asyncio
async def test_list_sessions_with_skill_data_route_is_not_shadowed(tmp_path: Path) -> None:
    async with _run_server(tmp_path) as base_url:
        token = await _register_user(base_url, username="skill-data-user")
        skill_session_id = await _create_session(
            base_url,
            token,
            intent="技能编辑",
        )

        async with httpx.AsyncClient(
            base_url=base_url,
            headers={"Authorization": f"Bearer {token}"},
            timeout=10,
            trust_env=False,
        ) as client:
            response = await client.get("/api/sessions/with-skill-data")

        assert response.status_code == 200
        payload = response.json()
        assert isinstance(payload, list)
        assert [item["session"]["id"] for item in payload] == [skill_session_id]
        assert payload[0]["session"]["solution_id"] == "skill_editor"
        assert "template_id" not in payload[0]["session"]


class _SocketCollector:
    def __init__(self) -> None:
        self.events: dict[str, list[dict[str, Any]]] = defaultdict(list)
        self.queues: dict[str, asyncio.Queue[dict[str, Any]]] = defaultdict(asyncio.Queue)
        self.stream: list[dict[str, Any]] = []

    def bind(self, client: socketio.AsyncClient) -> None:
        for event_name in (
            "turn:start",
            "turn:patch",
            "turn:end",
            "system:error",
            "chat:end",
            "workspace:files_changed",
        ):
            client.on(event_name, self._handler(event_name))

    def _handler(self, event_name: str):
        async def _inner(payload: dict[str, Any]) -> None:
            self.events[event_name].append(payload)
            if "sequence" in payload:
                self.stream.append(payload)
            await self.queues[event_name].put(payload)

        return _inner

    async def wait_for(
        self,
        event_name: str,
        *,
        predicate: Any = None,
        timeout: float = 15,
    ) -> dict[str, Any]:
        while True:
            payload = await asyncio.wait_for(self.queues[event_name].get(), timeout=timeout)
            if predicate is None or predicate(payload):
                return payload


def _assert_monotonic_sequences(payloads: list[dict[str, Any]]) -> None:
    last_sequence = 0
    for payload in payloads:
        sequence = int(payload["sequence"])
        assert sequence > last_sequence
        assert payload.get("turn_id")
        last_sequence = sequence


def _assistant_turn_by_text(turns: list[dict[str, Any]], text: str) -> dict[str, Any]:
    for turn in turns:
        if turn.get("role") != "assistant":
            continue
        blocks = turn.get("blocks", [])
        if any(block.get("type") == "text" and block.get("content") == text for block in blocks):
            return turn
    raise AssertionError(f"assistant turn with text '{text}' not found")


def _assistant_turn_by_tool_call(turns: list[dict[str, Any]], tool_call_id: str) -> dict[str, Any]:
    for turn in turns:
        if turn.get("role") != "assistant":
            continue
        if any(tool_call.get("id") == tool_call_id for tool_call in turn.get("tool_calls", [])):
            return turn
    raise AssertionError(f"assistant turn with tool_call '{tool_call_id}' not found")


@pytest.mark.asyncio
async def test_workspace_files_changed_emits_when_subscribed_workspace_changes(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from blade_agent.host.workspace import FileWatcher

    monkeypatch.setattr(FileWatcher, "POLL_INTERVAL_SECONDS", 0.1)
    async with _run_server(tmp_path) as base_url:
        token = await _register_user(base_url, username="workspace-watch-user")
        session_id = await _create_session(base_url, token, intent="workspace-watch")

        collector = _SocketCollector()
        sio = socketio.AsyncClient()
        collector.bind(sio)
        await sio.connect(base_url, auth=_socket_auth(token), socketio_path="/socket.io")
        try:
            await sio.call("session:subscribe", {"session_id": session_id}, timeout=2)
            workspace = tmp_path / "workspace" / session_id / "workspace"
            (workspace / "changed.txt").write_text("changed", encoding="utf-8")

            event = await collector.wait_for(
                "workspace:files_changed",
                predicate=lambda payload: payload.get("session_id") == session_id,
                timeout=2,
            )

            assert event == {"session_id": session_id}
        finally:
            await sio.disconnect()


@pytest.mark.asyncio
@pytest.mark.timeout(120)
async def test_python_sdk_receives_projection_stream_from_current_server(tmp_path: Path) -> None:
    async with _run_server(tmp_path) as base_url:
        token = await _register_user(base_url, username="python-sdk-contract")
        async with BladeAgentClient(base_url, token=token) as client:
            session = await client.create_session(intent="python-sdk-projection-contract")
            try:
                kinds = [
                    event.kind
                    async for event in client.chat(session.id, message="say hello", headless=True)
                ]
            finally:
                await client.delete_session(session.id)

    assert "turn:start" in kinds
    assert "turn:end" in kinds
    assert kinds[-1] == "chat:end"


@pytest.mark.asyncio
@pytest.mark.timeout(120)
async def test_server_rest_socket_projection_e2e(tmp_path: Path) -> None:
    async with _run_server(tmp_path) as base_url:
        token = await _register_user(base_url)
        session_id = await _create_session(base_url, token, intent="projection-e2e")

        collector = _SocketCollector()
        sio = socketio.AsyncClient()
        collector.bind(sio)
        await sio.connect(base_url, auth=_socket_auth(token), socketio_path="/socket.io")
        try:
            await sio.emit(
                "session:subscribe",
                {"session_id": session_id, "event_format": "projection"},
            )

            await sio.emit("chat:send", {"session_id": session_id, "message": "say hello"})
            hello_end = await collector.wait_for(
                "turn:end",
                predicate=lambda payload: any(
                    block.get("type") == "text" and block.get("content") == "你好，世界"
                    for block in payload.get("blocks", [])
                ),
            )
            assert hello_end["status"] == "completed"
            hello_chat_end = await collector.wait_for(
                "chat:end",
                predicate=lambda payload: payload.get("session_id") == session_id,
            )
            assert hello_chat_end["status"] == "completed"

            await sio.emit("chat:send", {"session_id": session_id, "message": "run bash please"})
            bash_end = await collector.wait_for(
                "turn:end",
                predicate=lambda payload: any(
                    tool_call.get("id") == "tc-bash" for tool_call in payload.get("tool_calls", [])
                ),
            )
            bash_tool = next(
                tool_call for tool_call in bash_end["tool_calls"] if tool_call["id"] == "tc-bash"
            )
            assert bash_tool["tool_name"] == "Bash"
            assert bash_tool["status"] == "done"

            # This fixture deliberately runs the Python uvicorn app directly;
            # the workspace file routes are owned by the Go gateway after the
            # stage-1 cut-over and are exercised by the Go/box e2e suite.
            # Seed the file in the fixture workspace instead of asserting a
            # route that this Python-only process no longer mounts.
            session_workspace = tmp_path / "workspace" / session_id / "workspace"
            session_workspace.joinpath("note.txt").write_text(
                "hello from file", encoding="utf-8"
            )

            await sio.emit("chat:send", {"session_id": session_id, "message": "read the note"})
            read_end = await collector.wait_for(
                "turn:end",
                predicate=lambda payload: any(
                    tool_call.get("id") == "tc-read" for tool_call in payload.get("tool_calls", [])
                ),
            )
            read_tool = next(
                tool_call for tool_call in read_end["tool_calls"] if tool_call["id"] == "tc-read"
            )
            assert read_tool["tool_name"] == "Read"
            assert read_tool["status"] == "done"

            await sio.emit(
                "chat:send",
                {"session_id": session_id, "message": "draft a plan", "mode": "planning"},
            )
            planning_enter = await collector.wait_for(
                "turn:end",
                predicate=lambda payload: any(
                    block.get("type") == "mode_change"
                    and block.get("content") == {"from": "executing", "to": "planning"}
                    for block in payload.get("blocks", [])
                ),
            )
            assert planning_enter["status"] == "completed"

            await sio.emit(
                "chat:send",
                {"session_id": session_id, "message": "back to execute", "mode": "executing"},
            )
            planning_exit = await collector.wait_for(
                "turn:end",
                predicate=lambda payload: any(
                    block.get("type") == "mode_change"
                    and block.get("content") == {"from": "planning", "to": "executing"}
                    for block in payload.get("blocks", [])
                ),
            )
            assert planning_exit["status"] == "completed"
            resume_end = await collector.wait_for(
                "turn:end",
                predicate=lambda payload: any(
                    block.get("type") == "text" and block.get("content") == "已恢复执行模式"
                    for block in payload.get("blocks", [])
                ),
            )
            assert resume_end["status"] == "completed"
            resume_chat_end = await collector.wait_for(
                "chat:end",
                predicate=lambda payload: payload.get("session_id") == session_id,
            )
            assert resume_chat_end["status"] == "completed"

            _assert_monotonic_sequences(collector.stream)
            assert hello_end["sequence"] < bash_end["sequence"] < read_end["sequence"]
            assert read_end["sequence"] < planning_enter["sequence"] < planning_exit["sequence"]
            assert planning_exit["sequence"] < resume_end["sequence"]

            async with httpx.AsyncClient(
                base_url=base_url,
                headers={"Authorization": f"Bearer {token}"},
                timeout=10,
                trust_env=False,
            ) as client:
                history_response = await client.get(f"/api/sessions/{session_id}/messages")
                history_response.raise_for_status()
                turns = history_response.json()

            hello_history = _assistant_turn_by_text(turns, "你好，世界")
            assert hello_history["blocks"] == hello_end["blocks"]
            assert hello_history["tool_calls"] == hello_end["tool_calls"]

            bash_history = _assistant_turn_by_tool_call(turns, "tc-bash")
            assert bash_history["blocks"] == bash_end["blocks"]
            assert bash_history["tool_calls"] == bash_end["tool_calls"]
            _assistant_turn_by_text(turns, "bash 执行完成")

            read_history = _assistant_turn_by_tool_call(turns, "tc-read")
            assert read_history["blocks"] == read_end["blocks"]
            assert read_history["tool_calls"] == read_end["tool_calls"]
            _assistant_turn_by_text(turns, "read 执行完成")

            assert any(
                any(
                    block.get("type") == "mode_change"
                    and block.get("content") == {"from": "executing", "to": "planning"}
                    for block in turn.get("blocks", [])
                )
                for turn in turns
            )
            assert any(
                any(
                    block.get("type") == "mode_change"
                    and block.get("content") == {"from": "planning", "to": "executing"}
                    for block in turn.get("blocks", [])
                )
                for turn in turns
            )
        finally:
            await sio.disconnect()


@pytest.mark.asyncio
@pytest.mark.e2e
@pytest.mark.docker
@pytest.mark.process
async def test_server_bash_via_sandbox_service_e2e(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """普通用户会话的 Bash 工具调用要打到真实运行的
    blade-sandbox（130.55:9090），不是本机 DockerSandboxProvider。

    跟 test_sandbox_service_provider.py 的区别：那边测 SandboxServiceProvider 这个类
    本身（假 gRPC client），这里测 _engine_runtime.py 的开关接线
    （_create_sandbox_provider 分支）在真实 create_app()/Engine/工具执行链路里是否
    真的生效——不能只用独立脚本模拟证明，必须走真实 uvicorn + socketio + Engine。
    """
    service_url = os.environ.get("BLADE_BSS_E2E_URL", "").strip()
    service_token = os.environ.get("BLADE_BSS_E2E_TOKEN", "").strip()
    if not service_url or not service_token:
        pytest.skip("设置 BLADE_BSS_E2E_URL 和 BLADE_BSS_E2E_TOKEN 后运行真实 BSS 联调")
    monkeypatch.setenv("BLADE_SERVICE_SANDBOX_URL", service_url)
    monkeypatch.setenv("BLADE_SANDBOX_SERVICE_TOKEN", service_token)

    username = f"sbsvc-e2e-{os.getpid()}"
    user_id = f"user-{username}"
    container_name = f"blade-user-{user_id}-default"
    volume_name = f"blade-user-home-{user_id}"

    try:
        async with _run_server(tmp_path) as base_url:
            token = await _register_user(base_url, username=username)
            session_id = await _create_session(base_url, token, intent="sandbox-service-e2e")

            # 这份 e2e 套件里 "turn:start"/"turn:end" 这类逐事件 socket 名字已经不是
            # 当前实现的真实形状了（bridge.py::_emit_routed_events 现在把事件打包发
            # 一个批量的 "turn:events"，个体事件名只在早期 SDK 兼容层才重新拆出来）；
            # 真机测的时候连同基线用的 sibling 测试（test_server_socket_askuser_
            # resume_e2e）一起在这台机器上跑过，两个都收不到 "turn:end"——这是这份
            # 测试文件本身的既有 staleness，跟 sandbox_service_enabled 无关，不在本次
            # 改动范围内修。这里改成等真正稳定存在的 "chat:end"，再用 REST 历史接口
            # 校验 Bash 工具调用真的执行成功、输出正确——一样是走真实 server/Engine/
            # SandboxServiceProvider，只是不依赖这条已经过时的事件名。
            collector = _SocketCollector()
            sio = socketio.AsyncClient()
            collector.bind(sio)
            await sio.connect(base_url, auth=_socket_auth(token), socketio_path="/socket.io")
            try:
                await sio.emit("session:subscribe", {"session_id": session_id})
                await sio.emit(
                    "chat:send", {"session_id": session_id, "message": "run bash please"}
                )
                chat_end = await collector.wait_for(
                    "chat:end",
                    predicate=lambda payload: payload.get("session_id") == session_id,
                    timeout=30,
                )
                assert chat_end["status"] == "completed"
            finally:
                await sio.disconnect()

            async with httpx.AsyncClient(
                base_url=base_url,
                headers={"Authorization": f"Bearer {token}"},
                timeout=10,
                trust_env=False,
            ) as client:
                history_response = await client.get(f"/api/sessions/{session_id}/messages")
                history_response.raise_for_status()
                entries = history_response.json()

            tool_result = next(
                entry
                for entry in entries
                if entry.get("kind") == "message"
                and entry["message"].get("role") == "tool"
                and entry["message"].get("tool_call_id") == "tc-bash"
            )
            tool_result_content = json.loads(tool_result["message"]["content"])
            assert tool_result_content["exit_code"] == 0
            assert tool_result_content["output"] == "bash-e2e"

            final_reply = next(
                entry
                for entry in entries
                if entry.get("kind") == "message"
                and entry["message"].get("role") == "assistant"
                and entry["message"].get("content") == "bash 执行完成"
            )
            assert final_reply is not None

        # 真正证明走的是 SandboxServiceProvider 而不是本机 DockerSandboxProvider：
        # container_name 是真实 blade-sandbox（独立 Go 进程）自己的命名约定
        # （ContainerName，blade-sandbox/internal/driver/docker/spec.go），只有它自己
        # 的 EnsureRunning 会建出这个名字的容器——DockerSandboxProvider 走完全不同的
        # 命名规则，两者不可能混淆，这不是靠日志推断，是直接查真实 docker 状态。
        inspect = subprocess.run(
            ["docker", "inspect", container_name],
            capture_output=True,
            text=True,
        )
        assert inspect.returncode == 0, (
            f"blade-sandbox 没有为 {user_id} 建出容器 {container_name}——"
            f"说明 Bash 工具调用没有真的走 SandboxServiceProvider。stderr={inspect.stderr}"
        )
    finally:
        subprocess.run(["docker", "rm", "-f", container_name], capture_output=True)
        subprocess.run(["docker", "volume", "rm", "-f", volume_name], capture_output=True)


@pytest.mark.asyncio
async def test_server_session_routes_require_owner(tmp_path: Path) -> None:
    async with _run_server(tmp_path) as base_url:
        owner_token = await _register_user(base_url, username="owner-user")
        intruder_token = await _register_user(base_url, username="intruder-user")
        session_id = await _create_session(base_url, owner_token, intent="private-session")

        async with httpx.AsyncClient(
            base_url=base_url,
            headers={"Authorization": f"Bearer {intruder_token}"},
            timeout=10,
            trust_env=False,
        ) as client:
            session_response = await client.get(f"/api/sessions/{session_id}")
            messages_response = await client.get(f"/api/sessions/{session_id}/messages")
            tasks_response = await client.get(f"/api/sessions/{session_id}/tasks")
            check_skill_file_response = await client.get(
                f"/api/sessions/{session_id}/check-skill-file"
            )
            skill_info_response = await client.get(f"/api/sessions/{session_id}/skill-info")
            create_test_session_response = await client.post(
                f"/api/sessions/{session_id}/create-skill-test-session",
                json={},
            )
            reset_test_response = await client.post(
                f"/api/sessions/{session_id}/reset-skill-test",
                json={},
            )

        assert session_response.status_code == 403
        assert messages_response.status_code == 403
        assert tasks_response.status_code == 403
        assert check_skill_file_response.status_code == 403
        assert skill_info_response.status_code == 403
        assert create_test_session_response.status_code == 403
        assert reset_test_response.status_code == 403


@pytest.mark.asyncio
async def test_server_shared_session_routes_allow_read_only_viewer(tmp_path: Path) -> None:
    async with _run_server(tmp_path) as base_url:
        owner_token = await _register_user(base_url, username="shared-owner")
        viewer_token = await _register_user(base_url, username="shared-viewer")
        session_id = await _create_session(base_url, owner_token, intent="shared-session")

        async with httpx.AsyncClient(
            base_url=base_url,
            headers={"Authorization": f"Bearer {owner_token}"},
            timeout=10,
            trust_env=False,
        ) as owner_client:
            share_response = await owner_client.patch(
                f"/api/sessions/{session_id}/sharing",
                json={"shared": True},
            )
            owner_session_response = await owner_client.get(f"/api/sessions/{session_id}")
            owner_list_response = await owner_client.get("/api/sessions")

        async with httpx.AsyncClient(
            base_url=base_url,
            headers={"Authorization": f"Bearer {viewer_token}"},
            timeout=10,
            trust_env=False,
        ) as viewer_client:
            viewer_session_response = await viewer_client.get(f"/api/sessions/{session_id}")
            viewer_messages_response = await viewer_client.get(f"/api/sessions/{session_id}/messages")
            viewer_tasks_response = await viewer_client.get(f"/api/sessions/{session_id}/tasks")
            viewer_share_response = await viewer_client.patch(
                f"/api/sessions/{session_id}/sharing",
                json={"shared": False},
            )
            viewer_delete_response = await viewer_client.delete(f"/api/sessions/{session_id}")

        assert share_response.status_code == 200
        assert share_response.json() == {"shared": True}
        assert owner_session_response.status_code == 200
        assert owner_session_response.json()["viewer_role"] == "owner"
        assert owner_session_response.json()["shared"] is True
        assert owner_list_response.status_code == 200
        assert owner_list_response.json()["items"][0]["viewer_role"] == "owner"
        assert owner_list_response.json()["items"][0]["shared"] is True

        assert viewer_session_response.status_code == 200
        assert viewer_session_response.json()["viewer_role"] == "viewer"
        assert viewer_session_response.json()["shared"] is True
        assert viewer_session_response.json()["user_id"] is None
        assert viewer_messages_response.status_code == 200
        assert isinstance(viewer_messages_response.json(), list)
        assert viewer_tasks_response.status_code == 200
        assert isinstance(viewer_tasks_response.json(), list)
        assert viewer_tasks_response.json() == []
        assert viewer_share_response.status_code == 403
        assert viewer_delete_response.status_code == 403

        async with httpx.AsyncClient(
            base_url=base_url,
            headers={"Authorization": f"Bearer {owner_token}"},
            timeout=10,
            trust_env=False,
        ) as owner_client:
            unshare_response = await owner_client.patch(
                f"/api/sessions/{session_id}/sharing",
                json={"shared": False},
            )

        async with httpx.AsyncClient(
            base_url=base_url,
            headers={"Authorization": f"Bearer {viewer_token}"},
            timeout=10,
            trust_env=False,
        ) as viewer_client:
            private_session_response = await viewer_client.get(f"/api/sessions/{session_id}")
            private_messages_response = await viewer_client.get(f"/api/sessions/{session_id}/messages")
            private_tasks_response = await viewer_client.get(f"/api/sessions/{session_id}/tasks")

        assert unshare_response.status_code == 200
        assert unshare_response.json() == {"shared": False}
        assert private_session_response.status_code == 403
        assert private_messages_response.status_code == 403
        assert private_tasks_response.status_code == 403


@pytest.mark.asyncio
async def test_server_shared_session_socket_allows_viewer_subscribe_but_blocks_chat(
    tmp_path: Path,
) -> None:
    async with _run_server(tmp_path) as base_url:
        owner_token = await _register_user(base_url, username="socket-owner")
        viewer_token = await _register_user(base_url, username="socket-viewer")
        session_id = await _create_session(base_url, owner_token, intent="shared-socket")

        async with httpx.AsyncClient(
            base_url=base_url,
            headers={"Authorization": f"Bearer {owner_token}"},
            timeout=10,
            trust_env=False,
        ) as owner_client:
            share_response = await owner_client.patch(
                f"/api/sessions/{session_id}/sharing",
                json={"shared": True},
            )
        assert share_response.status_code == 200

        owner_sio = socketio.AsyncClient()
        viewer_sio = socketio.AsyncClient()
        viewer_collector = _SocketCollector()
        owner_collector = _SocketCollector()
        viewer_collector.bind(viewer_sio)
        owner_collector.bind(owner_sio)

        await viewer_sio.connect(
            base_url, auth=_socket_auth(viewer_token), socketio_path="/socket.io"
        )
        await owner_sio.connect(
            base_url, auth=_socket_auth(owner_token), socketio_path="/socket.io"
        )
        try:
            await viewer_sio.emit("session:subscribe", {"session_id": session_id})
            await owner_sio.emit("chat:send", {"session_id": session_id, "message": "say hello"})

            viewer_start = await viewer_collector.wait_for(
                "turn:start",
                predicate=lambda payload: payload.get("session_id") == session_id,
            )
            viewer_end = await viewer_collector.wait_for(
                "turn:end",
                predicate=lambda payload: payload.get("session_id") == session_id,
            )
            viewer_chat_end = await viewer_collector.wait_for(
                "chat:end",
                predicate=lambda payload: payload.get("session_id") == session_id
                and payload.get("status") == "completed",
            )

            assert viewer_start["session_id"] == session_id
            assert viewer_end["session_id"] == session_id
            assert viewer_chat_end["status"] == "completed"

            await viewer_sio.emit("chat:send", {"session_id": session_id, "message": "viewer blocked"})
            error = await viewer_collector.wait_for(
                "system:error",
                predicate=lambda payload: payload.get("message") == "Access denied for session",
            )

            assert error["message"] == "Access denied for session"
            assert owner_collector.events["system:error"] == []
        finally:
            await owner_sio.disconnect()
            await viewer_sio.disconnect()


@pytest.mark.asyncio
async def test_server_socket_askuser_resume_e2e(tmp_path: Path) -> None:
    async with _run_server(tmp_path) as base_url:
        token = await _register_user(base_url, username="askuser-e2e")
        session_id = await _create_session(base_url, token, intent="askuser-e2e")

        collector = _SocketCollector()
        sio = socketio.AsyncClient()
        collector.bind(sio)
        await sio.connect(base_url, auth=_socket_auth(token), socketio_path="/socket.io")
        try:
            await sio.emit("session:subscribe", {"session_id": session_id})

            await sio.emit("chat:send", {"session_id": session_id, "message": "ask me for confirmation"})
            first_start = await collector.wait_for(
                "turn:start",
                predicate=lambda payload: payload.get("session_id") == session_id,
            )
            paused_turn = await collector.wait_for(
                "turn:end",
                predicate=lambda payload: any(
                    tool_call.get("id") == "tc-ask" for tool_call in payload.get("tool_calls", [])
                ),
            )
            paused_chat_end = await collector.wait_for(
                "chat:end",
                predicate=lambda payload: payload.get("session_id") == session_id
                and payload.get("status") == "paused",
            )

            assert first_start["turn_id"] == paused_turn["turn_id"]
            assert paused_turn["status"] == "paused"
            assert paused_chat_end["status"] == "paused"

            answer_message = "关于需要确认的问题，用户的回答如下：\n- 继续执行吗？ -> 继续"
            await sio.emit(
                "chat:send",
                {
                    "session_id": session_id,
                    "message": answer_message,
                    "askuser_answer": {
                        "tool_call_id": "tc-ask",
                        "selections": {"0": [0]},
                        "custom": {},
                    },
                },
            )
            resumed_start = await collector.wait_for(
                "turn:start",
                predicate=lambda payload: payload.get("session_id") == session_id
                and payload.get("turn_id") != first_start["turn_id"],
            )
            resumed_turn = await collector.wait_for(
                "turn:end",
                predicate=lambda payload: any(
                    block.get("type") == "text" and block.get("content") == "已根据你的回答继续执行"
                    for block in payload.get("blocks", [])
                ),
            )
            resumed_chat_end = await collector.wait_for(
                "chat:end",
                predicate=lambda payload: payload.get("session_id") == session_id
                and payload.get("status") == "completed",
            )

            assert resumed_start["turn_id"] != first_start["turn_id"]
            assert resumed_turn["turn_id"] == resumed_start["turn_id"]
            assert resumed_chat_end["status"] == "completed"

            async with httpx.AsyncClient(
                base_url=base_url,
                headers={"Authorization": f"Bearer {token}"},
                timeout=10,
                trust_env=False,
            ) as client:
                history_response = await client.get(f"/api/sessions/{session_id}/messages")
                history_response.raise_for_status()
                turns = history_response.json()

            user_turns = [turn for turn in turns if turn.get("role") == "user"]
            assert any(
                any(
                    block.get("type") == "text" and block.get("content") == answer_message
                    for block in turn.get("blocks", [])
                )
                for turn in user_turns
            )
            _assistant_turn_by_text(turns, "已根据你的回答继续执行")
        finally:
            await sio.disconnect()


@pytest.mark.asyncio
async def test_server_socket_stop_emits_interrupted_turn(tmp_path: Path) -> None:
    async with _run_server(tmp_path) as base_url:
        token = await _register_user(base_url)
        session_id = await _create_session(base_url, token, intent="stop-e2e")

        collector = _SocketCollector()
        sio = socketio.AsyncClient()
        collector.bind(sio)
        await sio.connect(base_url, auth=_socket_auth(token), socketio_path="/socket.io")
        try:
            await sio.emit("session:subscribe", {"session_id": session_id})
            await sio.emit("chat:send", {"session_id": session_id, "message": "please stop"})
            await collector.wait_for("turn:start")
            stop_ack = await sio.call("chat:stop", {"session_id": session_id}, timeout=10)
            interrupted = await collector.wait_for(
                "turn:end",
                predicate=lambda payload: payload.get("status") == "interrupted",
                timeout=10,
            )
            assert stop_ack["status"] == "interrupted"
            assert interrupted["status"] == "interrupted"
            assert interrupted["turn_id"]
        finally:
            await sio.disconnect()


@pytest.mark.asyncio
async def test_server_socket_stop_cancels_outer_task_before_engine_chat(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    init_started = asyncio.Event()
    release_init = asyncio.Event()

    async def _blocking_chat(*args: Any, **kwargs: Any) -> None:
        init_started.set()
        await release_init.wait()

    async with _run_server(tmp_path) as base_url:
        token = await _register_user(base_url, username="stop-before-chat")
        session_id = await _create_session(base_url, token, intent="stop before chat")
        monkeypatch.setattr(get_engine(), "chat", _blocking_chat)

        collector = _SocketCollector()
        sio = socketio.AsyncClient()
        collector.bind(sio)
        await sio.connect(base_url, auth=_socket_auth(token), socketio_path="/socket.io")
        try:
            await sio.emit("session:subscribe", {"session_id": session_id})
            await sio.emit("chat:send", {"session_id": session_id, "message": "say hello"})
            await asyncio.wait_for(init_started.wait(), timeout=5)

            outer_task = get_background_sessions()[session_id]
            assert not outer_task.done()

            stop_ack = await sio.call("chat:stop", {"session_id": session_id}, timeout=10)
            chat_end = await collector.wait_for(
                "chat:end",
                predicate=lambda payload: payload.get("session_id") == session_id,
            )

            assert stop_ack["status"] == "interrupted"
            assert chat_end["status"] == "interrupted"
            with contextlib.suppress(asyncio.CancelledError):
                await outer_task
            assert outer_task.cancelled()
            assert get_engine().session_manager.index.get(session_id).status == SessionStatus.INTERRUPTED
        finally:
            release_init.set()
            await sio.disconnect()


@pytest.mark.asyncio
async def test_server_socket_stop_during_engine_chat_setup_emits_interrupted_chat_end(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    chat_called = asyncio.Event()
    release_chat = asyncio.Event()

    async with _run_server(tmp_path) as base_url:
        token = await _register_user(base_url, username="stop-during-chat-setup")
        session_id = await _create_session(base_url, token, intent="stop during chat setup")
        engine = get_engine()

        async def _blocking_chat(*args: Any, **kwargs: Any) -> None:
            del args, kwargs
            chat_called.set()
            await release_chat.wait()

        monkeypatch.setattr(engine, "chat", _blocking_chat)

        collector = _SocketCollector()
        sio = socketio.AsyncClient()
        collector.bind(sio)
        await sio.connect(base_url, auth=_socket_auth(token), socketio_path="/socket.io")
        try:
            await sio.emit("session:subscribe", {"session_id": session_id})
            await sio.emit("chat:send", {"session_id": session_id, "message": "say hello"})
            await asyncio.wait_for(chat_called.wait(), timeout=5)

            stop_ack = await sio.call("chat:stop", {"session_id": session_id}, timeout=10)
            chat_end = await collector.wait_for(
                "chat:end",
                predicate=lambda payload: payload.get("session_id") == session_id,
            )

            assert stop_ack["status"] == "interrupted"
            assert chat_end["status"] == "interrupted"
            assert engine.session_manager.index.get(session_id).status == SessionStatus.INTERRUPTED
        finally:
            release_chat.set()
            await sio.disconnect()


@pytest.mark.asyncio
async def test_server_socket_stop_gis_before_chat_emits_interrupted_chat_end(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    init_started = asyncio.Event()
    release_init = asyncio.Event()

    async def _blocking_chat(*args: Any, **kwargs: Any) -> None:
        init_started.set()
        await release_init.wait()

    async with _run_server(tmp_path) as base_url:
        token = await _register_user(base_url, username="gis-stop-before-chat")
        session_id = await _create_session(base_url, token, intent="gis stop before chat")
        engine = get_engine()
        monkeypatch.setattr(engine, "chat", _blocking_chat)

        collector = _SocketCollector()
        sio = socketio.AsyncClient()
        collector.bind(sio)
        await sio.connect(base_url, auth=_socket_auth(token), socketio_path="/socket.io")
        try:
            await sio.emit("session:subscribe", {"session_id": session_id})
            response = await sio.call(
                "gis.event.analysis.request",
                {
                    "event_type": "analysis_request",
                    "message_id": "gis-stop-before-chat-001",
                    "workspace_id": "workspace-1",
                    "session_id": session_id,
                    "trigger_mode": "text_only",
                    "user_prompt": "分析当前态势",
                    "scope": {},
                },
                timeout=5,
            )
            assert response["accepted"] is True
            await asyncio.wait_for(init_started.wait(), timeout=5)

            await sio.emit("chat:stop", {"session_id": session_id})
            chat_end = await collector.wait_for(
                "chat:end",
                predicate=lambda payload: payload.get("session_id") == session_id,
            )

            assert chat_end["status"] == "interrupted"
            assert engine.session_manager.index.get(session_id).status == SessionStatus.INTERRUPTED
        finally:
            release_init.set()
            await sio.disconnect()


@pytest.mark.asyncio
async def test_server_socket_engine_chat_setup_error_emits_failed_chat_end(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async with _run_server(tmp_path) as base_url:
        token = await _register_user(base_url, username="chat-setup-error")
        session_id = await _create_session(base_url, token, intent="chat setup error")
        engine = get_engine()

        async def _raise_setup_error(*args: Any, **kwargs: Any) -> None:
            del args, kwargs
            raise RuntimeError("chat setup failed")

        monkeypatch.setattr(engine, "chat", _raise_setup_error)

        collector = _SocketCollector()
        sio = socketio.AsyncClient()
        collector.bind(sio)
        await sio.connect(base_url, auth=_socket_auth(token), socketio_path="/socket.io")
        try:
            await sio.emit("session:subscribe", {"session_id": session_id})
            await sio.emit("chat:send", {"session_id": session_id, "message": "say hello"})

            error = await collector.wait_for(
                "system:error",
                predicate=lambda payload: payload.get("session_id") == session_id,
            )
            chat_end = await collector.wait_for(
                "chat:end",
                predicate=lambda payload: payload.get("session_id") == session_id,
            )

            assert error["message"] == "chat setup failed"
            assert chat_end["status"] == "failed"
        finally:
            await sio.disconnect()


@pytest.mark.asyncio
async def test_server_socket_stop_requires_owner(tmp_path: Path) -> None:
    async with _run_server(tmp_path) as base_url:
        owner_token = await _register_user(base_url, username="owner-stop")
        intruder_token = await _register_user(base_url, username="intruder-stop")
        session_id = await _create_session(base_url, owner_token, intent="private-stop")

        collector = _SocketCollector()
        sio = socketio.AsyncClient()
        collector.bind(sio)
        await sio.connect(
            base_url, auth=_socket_auth(intruder_token), socketio_path="/socket.io"
        )
        try:
            await sio.emit("chat:stop", {"session_id": session_id})
            error = await collector.wait_for(
                "system:error",
                predicate=lambda payload: payload.get("message") == "Access denied for session",
            )
            assert error["message"] == "Access denied for session"
        finally:
            await sio.disconnect()
