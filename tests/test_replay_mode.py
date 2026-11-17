from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

from blade_agent.core.events import Event
from blade_agent.core.runtime.types import (
    ToolCallContext,
    ToolResult,
    ToolSpec,
)
from blade_agent.host.engine import Engine
from blade_agent.host.execution import LocalExecutionRuntime
from blade_agent.host.llm import EngineConfig
from blade_agent.host.orchestrator.replay import (
    ReplayModeError,
    build_initial_replay_state,
    get_next_replay_slice,
    is_same_intent,
    is_same_replay_input,
    run_replay_slice,
    validate_replay_source,
)
from blade_agent.host.orchestrator.chat_types import WorkspaceRuntimeContext
from blade_agent.host.sessions import SessionManager, SessionStatus
from blade_agent.host.tool_host.registry import DynamicToolEntry, ToolRegistry
from tests._helpers.fake_sandbox import fake_runtime_provider
from tests._helpers.replay import (
    _QueuedLLM,
    _bind_native_workspace,
    bind_offline_history,
    run_go_context_turn,
    go_replay_baseline_binary as go_replay_baseline_binary,
)


class _CollectingHandler:
    def __init__(self) -> None:
        self.events: list[Event] = []

    def on_event(self, event: Event) -> None:
        self.events.append(event)


class _WorkspaceChangingProvider:
    name = "file"

    def __init__(self) -> None:
        self.modes: list[str] = []
        self.contexts: list[ToolCallContext] = []

    def list_tools(self, *, include_providers=None) -> list[ToolSpec]:
        return [
            ToolSpec(
                name="Write",
                display_name="写入文件",
                description="",
                parameters={},
            )
        ]

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, object],
        *,
        context: ToolCallContext,
    ) -> ToolResult:
        self.modes.append(context.mode)
        self.contexts.append(context)
        return ToolResult(output="ok", metadata={"workspace_changed": True})


class _ReplayLoadProvider:
    name = "skill"

    def __init__(self, dynamic_provider: _WorkspaceChangingProvider) -> None:
        self._dynamic_provider = dynamic_provider

    def list_tools(self, *, include_providers=None) -> list[ToolSpec]:
        return [
            ToolSpec(
                name="LoadSkillTools",
                display_name="加载技能工具",
                description="",
                parameters={},
            )
        ]

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, object],
        *,
        context: ToolCallContext,
    ) -> ToolResult:
        del tool_name, arguments
        context.tool_registry.load_dynamic_tools([
            DynamicToolEntry(
                runtime_name="skill_dynamic:demo:DemoTool",
                llm_name="DemoTool",
                spec=ToolSpec(
                    name="DemoTool",
                    display_name="demo tool",
                    description="",
                    parameters={},
                ),
                provider=self._dynamic_provider,
                local_name="Write",
            )
        ])
        return ToolResult(output="loaded")


def _create_session(manager: SessionManager, session_id: str) -> None:
    bind_offline_history(manager)
    manager.create_session(session_id, "回放素材")


def test_build_initial_replay_state_points_to_first_user_message(tmp_path: Path) -> None:
    manager = SessionManager(tmp_path)
    _create_session(manager, "source")
    history = manager.history_store("source")
    first_id = history.append(
        {"kind": "message", "loop_name": "root", "message": {"role": "user", "content": "开始"}}
    )
    history.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {"role": "assistant", "content": "好的"},
        }
    )

    state = build_initial_replay_state(manager, "source", speed=5)

    assert state["source_session_id"] == "source"
    assert state["status"] == "replay"
    assert state["speed"] == 5
    assert state["next_source_entry_id"] == first_id


def test_build_initial_replay_state_derives_mode_before_first_user(tmp_path: Path) -> None:
    manager = SessionManager(tmp_path)
    _create_session(manager, "source")
    history = manager.history_store("source")
    history.append(
        {
            "kind": "mode_change",
            "loop_name": "root",
            "data": {"from": "executing", "to": "planning"},
        }
    )
    first_id = history.append(
        {"kind": "message", "loop_name": "root", "message": {"role": "user", "content": "开始"}}
    )

    state = build_initial_replay_state(manager, "source", speed=5)

    assert state["mode"] == "planning"
    assert state["next_source_entry_id"] == first_id


def test_validate_replay_source_rejects_running_session(tmp_path: Path) -> None:
    """还在跑的会话不能当素材：历史没落盘，回放会一句都放不出来就结束。

    挡在这里而不是某个按钮上——preview 和创建都走这个函数，加号菜单、
    /replay/new 链接和 SDK 三个入口才会一致。
    """
    manager = SessionManager(tmp_path)
    _create_session(manager, "source")
    manager.history_store("source").append(
        {"kind": "message", "loop_name": "root", "message": {"role": "user", "content": "问题"}}
    )
    manager.index.update_status("source", SessionStatus.RUNNING)

    with pytest.raises(ReplayModeError, match="还在进行中"):
        validate_replay_source(manager, "source")

    manager.index.update_status("source", SessionStatus.COMPLETED)
    validate_replay_source(manager, "source")


def test_validate_replay_source_rejects_child_loop(tmp_path: Path) -> None:
    manager = SessionManager(tmp_path)
    _create_session(manager, "source")
    manager.history_store("source").append(
        {
            "kind": "message",
            "loop_name": "child-1",
            "message": {"role": "assistant", "content": "子任务"},
        }
    )

    with pytest.raises(ReplayModeError, match="并行处理"):
        validate_replay_source(manager, "source")


def test_get_next_replay_slice_stops_before_next_user_message(tmp_path: Path) -> None:
    manager = SessionManager(tmp_path)
    _create_session(manager, "source")
    history = manager.history_store("source")
    first_id = history.append(
        {"kind": "message", "loop_name": "root", "message": {"role": "user", "content": "问题一"}}
    )
    assistant_id = history.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {"role": "assistant", "content": "回答一"},
        }
    )
    second_id = history.append(
        {"kind": "message", "loop_name": "root", "message": {"role": "user", "content": "问题二"}}
    )

    replay_slice = get_next_replay_slice(
        manager,
        {"source_session_id": "source", "next_source_entry_id": first_id},
    )

    assert replay_slice is not None
    assert replay_slice.source_user_text == "问题一"
    assert [entry["id"] for entry in replay_slice.following_entries] == [assistant_id]
    assert replay_slice.next_source_entry_id == second_id


def test_is_same_intent_allows_minor_text_differences() -> None:
    assert is_same_intent("帮我生成销售报表。", "帮我生成销售报表")
    assert not is_same_intent("查询库存", "发送营销邮件")
    assert not is_same_intent("不要删除文件", "删除文件")
    assert not is_same_intent("文件", "删除文件")


def test_is_same_replay_input_requires_matching_non_text_parts() -> None:
    expected = [
        {"type": "text", "text": "分析这个"},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,A"}},
    ]
    same = [
        {"type": "text", "text": "分析这个"},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,A"}},
    ]
    different = [
        {"type": "text", "text": "分析这个"},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,B"}},
    ]

    assert is_same_replay_input(same, expected)
    assert not is_same_replay_input(different, expected)


@pytest.mark.asyncio
@pytest.mark.parametrize("metadata", [None, {"client_request_id": "request-one", "input_run_id": "run-one", "received_at": "2026-11-12T00:00:00Z", "time_zone": "Asia/Shanghai", "refs": [{"plugin_id": "knowledge", "resource_id": "document-one"}]}])
async def test_run_replay_slice_writes_actual_user_and_recorded_assistant(tmp_path: Path, metadata: dict | None) -> None:
    manager = SessionManager(tmp_path)
    _create_session(manager, "source")
    _create_session(manager, "replay")
    source_history = manager.history_store("source")
    first_id = source_history.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {"role": "user", "content": "历史提问"},
        }
    )
    source_history.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {"role": "assistant", "content": "历史回答"},
        }
    )
    state = {
        "source_session_id": "source",
        "status": "replay",
        "speed": 5,
        "next_source_entry_id": first_id,
    }

    next_state = await run_replay_slice(
        session_manager=manager,
        tool_registry=ToolRegistry(),
        session_id="replay",
        user_message="现场提问",
        replay_state=state,
        event_handler=None,
        input_metadata=metadata,
    )

    messages = [
        entry["message"]
        for entry in manager.history_store("replay").entries()
        if entry.get("kind") == "message"
    ]
    assert messages[0]["role"] == "user"
    assert messages[0]["content"] == "现场提问"
    assert messages[1]["role"] == "assistant"
    assert messages[1]["content"] == "历史回答"
    assert next_state["status"] == "autonomous"
    assert next_state["autonomous_reason"] == "completed"
    assert manager.index.get("replay").status == SessionStatus.COMPLETED

    records = [entry for entry in manager.history_store("replay").entries() if entry.get("kind") == "message" and entry.get("message", {}).get("role") == "user"]
    assert len(records) == 1
    if metadata:
        for key in ("client_request_id", "input_run_id", "received_at", "time_zone"):
            assert records[0][key] == metadata[key]
        assert records[0]["message"]["refs"] == metadata["refs"]
    else:
        assert "client_request_id" not in records[0]


@pytest.mark.asyncio
async def test_replay_attaches_existing_files_to_the_replayed_answer(tmp_path: Path) -> None:
    manager = SessionManager(tmp_path)
    _create_session(manager, "source")
    _create_session(manager, "replay")
    source = manager.history_store("source")
    user_id = source.append({"kind": "message", "message": {"role": "user", "content": "起草公文"}})
    assistant_id = source.append({"kind": "message", "message": {"role": "assistant", "content": "已起草公文"}})
    source.append_annotation({
        "kind": "post_chat_followup",
        "data": {
            "assistant_entry_id": assistant_id,
            "console_cwd": "/agent/sessions/source",
            "suggestions": ["源会话的建议"],
            "feedback_eligible": True,
            "final_artifacts": [
                {"kind": "file", "target": "/agent/sessions/source/公文.docx", "label": "公文"},
                {"kind": "file", "target": "公文.docx", "label": "公文"},
                {"kind": "file", "target": "missing.docx"},
                {"kind": "file", "target": "../outside.docx"},
                {"kind": "file", "target": "outside.docx"},
                {"kind": "link", "target": "https://example.com"},
            ],
        },
    })
    workspace = manager.sandbox_workspace_for_session("replay")
    workspace.mkdir(parents=True, exist_ok=True)
    (workspace / "公文.docx").write_bytes(b"test document")
    outside = tmp_path / "outside.docx"
    outside.write_bytes(b"other document")
    (workspace / "outside.docx").symlink_to(outside)

    handler = _CollectingHandler()
    await run_replay_slice(
        session_manager=manager,
        tool_registry=ToolRegistry(),
        session_id="replay",
        user_message="起草公文",
        replay_state={
            "source_session_id": "source",
            "status": "replay",
            "next_source_entry_id": user_id,
        },
        event_handler=handler,
    )

    replay = manager.history_store("replay")
    replay_id = next(e["id"] for e in replay.entries() if e.get("message", {}).get("role") == "assistant")
    assert replay_id != assistant_id
    expected = {
        "assistant_entry_id": replay_id,
        "final_artifacts": [{"kind": "file", "target": "公文.docx", "label": "公文"}],
    }
    assert [e["data"] for e in replay.annotations() if e["kind"] == "post_chat_followup"] == [expected]
    assert [e.payload for e in handler.events if e.type == "session:post_chat_followup"] == [expected]


@pytest.mark.usefixtures("offline_model_metadata")
@pytest.mark.process
@pytest.mark.asyncio
async def test_replay_skips_context_and_first_autonomous_request_publishes_baseline(
    tmp_path: Path, monkeypatch, go_replay_baseline_binary: Path,
) -> None:
    skill_dir = tmp_path / "skills" / "replay-parity"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        "---\nname: replay-parity\ndescription: replay parity skill\n---\nbody\n",
        encoding="utf-8",
    )
    runtime_root = tmp_path / "runtime-root"
    runtime_home = tmp_path / "runtime-home"
    source_workspace = tmp_path / "source-workspace"
    replay_workspace = tmp_path / "replay-workspace"
    runtime_home.mkdir()
    source_workspace.mkdir()
    replay_workspace.mkdir()
    llm = _QueuedLLM(
        [
            {"role": "assistant", "content": "历史回答"},
            {"role": "assistant", "content": "自主回答"},
        ]
    )
    engine = Engine(

        tmp_path / "engine-workspace",
        EngineConfig(model="engine-model", model_auth_mode="fixed_key", api_key="fixture-key"),
        llm_client=llm,
        execution_runtime=LocalExecutionRuntime(
            runtime_root,
            provider=fake_runtime_provider(runtime_root),
        ),
    )
    bind_offline_history(engine.session_manager)
    source_id = engine.create_session("回放素材", user_id="alice")
    _bind_native_workspace(engine, source_id, source_workspace, runtime_home)
    (source_workspace / "AGENTS.md").write_text(
        "SOURCE REPLAY INSTRUCTIONS",
        encoding="utf-8",
    )
    source_result = await run_go_context_turn(
        engine, go_replay_baseline_binary, source_id, "历史提问", "历史回答", monkeypatch,
    )
    assert source_result["records"][-1]["status"] == "completed"
    baseline_names = [
        entry["data"]["contribution_name"]
        for entry in engine.session_manager.history_store(source_id).entries()
        if entry.get("kind") == "context"
    ]
    assert {"runtime-working-directory", "agent-instructions-workspace-files", "memory"} <= set(baseline_names)
    # This offline engine has no Hub recommendations. An empty recall is
    # absent rather than a baseline Context (see load_skill_recommendations).
    assert "skill-recommendations" not in baseline_names

    replay_id = engine.create_replay_session(source_id, user_id="alice")
    next_state = await engine._run_replay_owned(replay_id, "历史提问")
    assert next_state is not None
    assert next_state["status"] == "autonomous"
    replay_history = engine.session_manager.history_store(replay_id)
    assert all(entry.get("kind") != "context" for entry in replay_history.all_entries())

    _bind_native_workspace(engine, replay_id, replay_workspace, runtime_home)
    (replay_workspace / "AGENTS.md").write_text(
        "AUTONOMOUS REPLAY INSTRUCTIONS",
        encoding="utf-8",
    )
    autonomous = await run_go_context_turn(
        engine, go_replay_baseline_binary, replay_id, "自主请求", "自主回答", monkeypatch,
    )
    assert autonomous["records"][-1]["status"] == "completed"
    replay_history = engine.session_manager.history_store(replay_id)
    visible_entries = replay_history.entries()
    assert llm.complete_calls == [], "The retired Python loop must never execute"
    assert visible_entries[-1]["message"]["content"] == "自主回答"
    history_contexts = [entry for entry in visible_entries if entry["kind"] == "context"]
    assert [entry["data"]["contribution_name"] for entry in history_contexts] == baseline_names
    model_text = "\n".join(str(message.get("content") or "") for message in autonomous["messages"])
    positions = [model_text.index(entry["message"]["content"]) for entry in history_contexts]
    assert positions == sorted(positions)
    assert "AUTONOMOUS REPLAY INSTRUCTIONS" in next(
        str(message.get("content"))
        for message in autonomous["messages"]
        if "<agent_instructions>" in str(message.get("content"))
    )

    live_contexts = [
        event["payload"]["turn"]
        for record in autonomous["records"]
        for event in record["events"]
        if event["type"] == "turn:snapshot"
        and event["payload"]["turn"]["kind"] == "context"
    ]
    assert [(turn["id"], turn["context_name"], turn["context_content"]) for turn in live_contexts] == [
        (entry["id"], entry["data"]["contribution_name"], entry["message"]["content"])
        for entry in history_contexts
    ]
    assert len(live_contexts) == len(history_contexts) == len(baseline_names)
    assert [turn["context_action"] for turn in live_contexts] == ["published"] * len(baseline_names)


@pytest.mark.asyncio
async def test_run_replay_slice_exits_when_replay_material_is_empty(tmp_path: Path) -> None:
    manager = SessionManager(tmp_path)
    _create_session(manager, "source")
    _create_session(manager, "replay")
    state = {
        "source_session_id": "source",
        "status": "replay",
        "speed": 5,
        "next_source_entry_id": None,
    }

    handler = _CollectingHandler()
    next_state = await run_replay_slice(
        session_manager=manager,
        tool_registry=ToolRegistry(),
        session_id="replay",
        user_message="现场提问",
        replay_state=state,
        event_handler=handler,
    )

    assert next_state is None
    assert [
        entry
        for entry in manager.history_store("replay").entries()
        if entry.get("kind") == "message"
    ] == []
    stored_state = manager.index.get("replay").replay_state
    assert stored_state["status"] == "autonomous"
    assert stored_state["autonomous_reason"] == "completed"
    assert manager.index.get("replay").status == SessionStatus.CREATED
    updates = [event for event in handler.events if event.type == "session:updated"]
    assert len(updates) == 1
    assert not updates[0].payload.get("followed_by_chat_end")


@pytest.mark.asyncio
async def test_run_replay_slice_marks_non_final_turn_completed(tmp_path: Path) -> None:
    manager = SessionManager(tmp_path)
    _create_session(manager, "source")
    _create_session(manager, "replay")
    source_history = manager.history_store("source")
    first_id = source_history.append(
        {"kind": "message", "loop_name": "root", "message": {"role": "user", "content": "问题一"}}
    )
    source_history.append(
        {"kind": "message", "loop_name": "root", "message": {"role": "assistant", "content": "回答一"}}
    )
    second_id = source_history.append(
        {"kind": "message", "loop_name": "root", "message": {"role": "user", "content": "问题二"}}
    )
    state = {
        "source_session_id": "source",
        "status": "replay",
        "speed": 5,
        "next_source_entry_id": first_id,
    }

    handler = _CollectingHandler()
    next_state = await run_replay_slice(
        session_manager=manager,
        tool_registry=ToolRegistry(),
        session_id="replay",
        user_message="现场问题一",
        replay_state=state,
        event_handler=handler,
    )

    assert next_state["status"] == "replay"
    assert next_state["next_source_entry_id"] == second_id
    assert manager.index.get("replay").status == SessionStatus.COMPLETED
    assert any(
        event.payload.get("followed_by_chat_end") is True
        for event in handler.events
        if event.type == "session:updated"
    )


    assert all(event.payload.get("replayed") is True for event in handler.events if event.type == "chat:end")

def test_update_replay_session_preserves_engine_progress(tmp_path: Path) -> None:
    """PATCH 不能用自己读到的旧快照覆盖引擎刚推进的播放进度。

    两个写入者（用户改倍速 / 引擎写回进度）必须走同一把锁做 read-modify-write，
    否则下一句会重放上一轮。
    """
    manager = SessionManager(tmp_path)
    _create_session(manager, "replay")
    manager.update_replay_state(
        "replay",
        {"source_session_id": "source", "status": "replay", "speed": 1, "next_source_entry_id": "e2"},
    )

    def merge(latest: dict[str, object]) -> dict[str, object]:
        return {**latest, "speed": 5}

    merged = manager.merge_replay_state("replay", merge)

    assert merged["speed"] == 5
    assert merged["next_source_entry_id"] == "e2"
    assert manager.index.get("replay").replay_state["next_source_entry_id"] == "e2"


def test_merge_replay_state_skips_write_when_merge_returns_none(tmp_path: Path) -> None:
    """不是回放会话时放弃修改，不要把 NULL 写回去。"""
    manager = SessionManager(tmp_path)
    _create_session(manager, "plain")

    assert manager.merge_replay_state("plain", lambda latest: None) is None
    assert manager.index.get("plain").replay_state is None


@pytest.mark.asyncio
async def test_run_replay_slice_keeps_exit_requested_during_turn(tmp_path: Path) -> None:
    """播放途中用户点了退出回放，这一轮的回写不能把它盖掉。

    next_state 是从 turn 开始时的快照拼出来的；不检查最新状态的话，界面会先
    显示退出成功、状态条消失，下一轮又悄悄回到回放。
    """
    manager = SessionManager(tmp_path)
    _create_session(manager, "source")
    _create_session(manager, "replay")
    source_history = manager.history_store("source")
    first_id = source_history.append(
        {"kind": "message", "loop_name": "root", "message": {"role": "user", "content": "问题一"}}
    )
    source_history.append(
        {"kind": "message", "loop_name": "root", "message": {"role": "assistant", "content": "回答一"}}
    )
    source_history.append(
        {"kind": "message", "loop_name": "root", "message": {"role": "user", "content": "问题二"}}
    )
    state = {
        "source_session_id": "source",
        "status": "replay",
        "speed": 5,
        "next_source_entry_id": first_id,
    }
    manager.update_replay_state("replay", {**state, "status": "autonomous", "autonomous_reason": "manual"})

    next_state = await run_replay_slice(
        session_manager=manager,
        tool_registry=ToolRegistry(),
        session_id="replay",
        user_message="现场问题一",
        replay_state=state,
        event_handler=None,
    )

    assert next_state["status"] == "autonomous"
    assert next_state["autonomous_reason"] == "manual"
    assert manager.index.get("replay").replay_state["status"] == "autonomous"


@pytest.mark.asyncio
async def test_run_replay_slice_keeps_speed_changed_during_turn(tmp_path: Path) -> None:
    """播放途中改的倍速同样不能被这一轮的回写盖回去。"""
    manager = SessionManager(tmp_path)
    _create_session(manager, "source")
    _create_session(manager, "replay")
    source_history = manager.history_store("source")
    first_id = source_history.append(
        {"kind": "message", "loop_name": "root", "message": {"role": "user", "content": "问题一"}}
    )
    source_history.append(
        {"kind": "message", "loop_name": "root", "message": {"role": "assistant", "content": "回答一"}}
    )
    source_history.append(
        {"kind": "message", "loop_name": "root", "message": {"role": "user", "content": "问题二"}}
    )
    state = {
        "source_session_id": "source",
        "status": "replay",
        "speed": 1,
        "next_source_entry_id": first_id,
    }
    manager.update_replay_state("replay", {**state, "speed": 5})

    next_state = await run_replay_slice(
        session_manager=manager,
        tool_registry=ToolRegistry(),
        session_id="replay",
        user_message="现场问题一",
        replay_state=state,
        event_handler=None,
    )

    assert next_state["speed"] == 5
    assert next_state["status"] == "replay"


@pytest.mark.asyncio
async def test_run_replay_slice_cancel_marks_session_interrupted(tmp_path: Path) -> None:
    manager = SessionManager(tmp_path)
    _create_session(manager, "source")
    _create_session(manager, "replay")
    source_history = manager.history_store("source")
    first_id = source_history.append(
        {"kind": "message", "loop_name": "root", "message": {"role": "user", "content": "开始"}}
    )
    source_history.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {"role": "assistant", "content": "这是一段足够长的回放内容，用来保证取消发生在回放过程中。"},
        }
    )
    handler = _CollectingHandler()
    state = {
        "source_session_id": "source",
        "status": "replay",
        "speed": 1,
        "next_source_entry_id": first_id,
    }

    task = asyncio.create_task(
        run_replay_slice(
            session_manager=manager,
            tool_registry=ToolRegistry(),
            session_id="replay",
            user_message="现场提问",
            replay_state=state,
            event_handler=handler,
        )
    )
    while not any(event.type == "chat:start" for event in handler.events):
        await asyncio.sleep(0)

    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert manager.index.get("replay").status == SessionStatus.INTERRUPTED
    assert any(
        event.type == "chat:end" and event.payload.get("status") == "interrupted"
        for event in handler.events
    )


@pytest.mark.asyncio
async def test_run_replay_slice_emits_replayed_marker_events(tmp_path: Path) -> None:
    manager = SessionManager(tmp_path)
    _create_session(manager, "source")
    _create_session(manager, "replay")
    source_history = manager.history_store("source")
    first_id = source_history.append(
        {"kind": "message", "loop_name": "root", "message": {"role": "user", "content": "开始"}}
    )
    source_history.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {
                "role": "assistant",
                "content": "执行工具",
                "tool_calls": [
                    {
                        "id": "call_1",
                        "type": "function",
                        "function": {"name": "ReplayTool", "arguments": "{}"},
                    }
                ],
            },
        }
    )
    saved = [{"n": 1, "id": "same", "tool_call_id": "child_call", "text": "old paragraph", "digest": "old"}]
    source_history.append({"kind": "message", "loop_name": "agent:child", "message": {
        "role": "tool", "tool_call_id": "child_call", "content": "child result",
        "_parent_fork_tool_call_id": "call_1", "_evidence": saved,
    }})
    source_history.append({"kind": "message", "loop_name": "root", "message": {
        "role": "tool", "tool_call_id": "call_1", "content": "recorded result",
    }})
    source_history.append(
        {
            "kind": "tool_ui",
            "loop_name": "root",
            "data": {"tool_call_id": "call_1", "ui": {"title": "预览"}},
        }
    )
    source_history.append(
        {
            "kind": "tool_bridge",
            "loop_name": "root",
            "data": {"tool_call_id": "call_1", "bridge": {"action": "preview.open"}},
        }
    )
    source_mode_entry_id = source_history.append(
        {
            "kind": "mode_change",
            "loop_name": "root",
            "data": {"from": "executing", "to": "planning"},
        }
    )
    source_history.append(
        {
            "kind": "plan_status",
            "loop_name": "root",
            "data": {"plan_yaml": "title: replay", "statuses": {"1": "done"}},
        }
    )
    source_history.append(
        {
            "kind": "ask_user_answer",
            "loop_name": "root",
            "data": {"tool_call_id": "ask_1", "answer": "继续"},
        }
    )
    handler = _CollectingHandler()

    await run_replay_slice(
        session_manager=manager,
        tool_registry=ToolRegistry(),
        session_id="replay",
        user_message="开始",
        replay_state={
            "source_session_id": "source",
            "status": "replay",
            "speed": 5,
            "next_source_entry_id": first_id,
        },
        event_handler=handler,
    )

    expected_evidence = [{**saved[0], "parent_tool_call_id": "call_1"}]
    result_event = next(event for event in handler.events if event.type == "tool:result:done")
    assert result_event.payload["evidence"] == expected_evidence
    copied_result = next(entry["message"] for entry in manager.history_store("replay").entries()
                         if entry.get("message", {}).get("role") == "tool")
    assert copied_result["_evidence"] == expected_evidence
    event_types = [event.type for event in handler.events]
    assert "loop:tool_ui" in event_types
    assert "loop:tool_bridge" in event_types
    assert "mode:change" in event_types
    replay_mode_entry = next(
        entry
        for entry in manager.history_store("replay").entries()
        if entry.get("kind") == "mode_change"
    )
    mode_event = next(event for event in handler.events if event.type == "mode:change")
    assert mode_event.payload["entry_id"] == replay_mode_entry["id"]
    assert mode_event.payload["entry_id"] != source_mode_entry_id
    assert "plan:status:update" in event_types
    assert "loop:ask_user_answer" in event_types
    response_done = next(
        event for event in handler.events if event.type == "llm:response:done"
    )
    assert response_done.payload["content"] == "执行工具"
    assert response_done.payload["tool_calls"][0]["id"] == "call_1"
    assistant = next(
        entry for entry in manager.history_store("replay").entries()
        if entry.get("message", {}).get("role") == "assistant"
    )
    for event in handler.events:
        if event.type in {"loop:turn", "llm:content:delta", "llm:tool_call:created", "llm:response:done", "tool:result:done"}:
            assert event.payload["turn_id"] == assistant["id"]
            assert event.payload["replayed"] is True


@pytest.mark.asyncio
async def test_replay_assistant_message_marks_every_event_replayed() -> None:
    """回放重发的输出事件都要带 `replayed`。

    前端靠这个标记把回放内容排除在"实时解码速度"之外；漏掉任何一类
    （正文、工具调用、响应结束）都会让那一类被当成新解码的 token，显示的
    速度由回放节奏决定。
    """
    from blade_agent.host.orchestrator.replay import _replay_assistant_message

    handler = _CollectingHandler()
    await _replay_assistant_message(
        session_id="s1",
        message={
            "role": "assistant",
            "content": "带工具调用的回复",
            "tool_calls": [
                {"id": "call_1", "function": {"name": "read_file", "arguments": "{}"}}
            ],
        },
        speed=1000,
        event_handler=handler,
    )

    emitted = [
        event
        for event in handler.events
        if event.type
        in {"llm:content:delta", "llm:tool_call:created", "llm:response:done"}
    ]
    assert emitted, "至少要发出输出类事件"
    for event in emitted:
        assert event.payload.get("replayed") is True, event.type


@pytest.mark.asyncio
async def test_run_replay_slice_emits_workspace_changed_for_replayed_tools(tmp_path: Path) -> None:
    manager = SessionManager(tmp_path)
    _create_session(manager, "source")
    _create_session(manager, "replay")
    source_history = manager.history_store("source")
    first_id = source_history.append(
        {"kind": "message", "loop_name": "root", "message": {"role": "user", "content": "写文件"}}
    )
    source_history.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {
                "role": "assistant",
                "content": "写入",
                "tool_calls": [
                    {
                        "id": "call_write",
                        "type": "function",
                        "function": {"name": "file:Write", "arguments": "{}"},
                    }
                ],
            },
        }
    )
    source_history.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {
                "role": "tool",
                "tool_call_id": "call_write",
                "name": "Write",
                "content": "ok",
            },
        }
    )
    provider = _WorkspaceChangingProvider()
    registry = ToolRegistry()
    registry.register(provider)
    handler = _CollectingHandler()

    await run_replay_slice(
        session_manager=manager,
        tool_registry=registry,
        session_id="replay",
        user_message="写文件",
        replay_state={
            "source_session_id": "source",
            "status": "replay",
            "speed": 5,
            "next_source_entry_id": first_id,
        },
        event_handler=handler,
    )

    assert "workspace:changed" in [event.type for event in handler.events]
    assert provider.modes == ["executing"]


@pytest.mark.asyncio
async def test_run_replay_slice_uses_runtime_workspace_root_for_project_tools(
    tmp_path: Path,
) -> None:
    manager = SessionManager(tmp_path)
    _create_session(manager, "source")
    _create_session(manager, "replay")
    source_history = manager.history_store("source")
    first_id = source_history.append(
        {"kind": "message", "loop_name": "root", "message": {"role": "user", "content": "写文件"}}
    )
    source_history.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {
                "role": "assistant",
                "content": "写入",
                "tool_calls": [
                    {
                        "id": "call_write",
                        "type": "function",
                        "function": {"name": "file:Write", "arguments": "{}"},
                    }
                ],
            },
        }
    )
    provider = _WorkspaceChangingProvider()
    registry = ToolRegistry()
    registry.register(provider)
    host_path = tmp_path / "projects" / "demo"
    tool_cwd = "/root/projects/demo"

    await run_replay_slice(
        session_manager=manager,
        tool_registry=registry,
        session_id="replay",
        user_message="写文件",
        replay_state={
            "source_session_id": "source",
            "status": "replay",
            "speed": 5,
            "next_source_entry_id": first_id,
        },
        event_handler=None,
        workspace_context=WorkspaceRuntimeContext(
            host_path=host_path,
            tool_cwd=tool_cwd,
            lease_binding="sandbox",
            validate_host_path=True,
        ),
    )

    assert provider.contexts[0].cwd == tool_cwd
    assert provider.contexts[0].workspace_root == str(host_path)


@pytest.mark.asyncio
async def test_run_replay_slice_supports_dynamic_skill_tools(tmp_path: Path) -> None:
    manager = SessionManager(tmp_path)
    _create_session(manager, "source")
    _create_session(manager, "replay")
    source_history = manager.history_store("source")
    first_id = source_history.append(
        {"kind": "message", "loop_name": "root", "message": {"role": "user", "content": "写文件"}}
    )
    source_history.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "id": "call_load",
                        "type": "function",
                        "function": {"name": "skill:LoadSkillTools", "arguments": "{}"},
                    }
                ],
            },
        }
    )
    source_history.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {"role": "tool", "tool_call_id": "call_load", "content": "loaded"},
        }
    )
    source_history.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "id": "call_dynamic",
                        "type": "function",
                        "function": {"name": "DemoTool", "arguments": "{}"},
                    }
                ],
            },
        }
    )
    source_history.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {"role": "tool", "tool_call_id": "call_dynamic", "content": "ok"},
        }
    )
    dynamic_provider = _WorkspaceChangingProvider()
    registry = ToolRegistry()
    registry.register(_ReplayLoadProvider(dynamic_provider))
    handler = _CollectingHandler()

    await run_replay_slice(
        session_manager=manager,
        tool_registry=registry,
        session_id="replay",
        user_message="写文件",
        replay_state={
            "source_session_id": "source",
            "status": "replay",
            "speed": 5,
            "next_source_entry_id": first_id,
        },
        event_handler=handler,
    )

    assert dynamic_provider.modes == ["executing"]
    workspace_events = [
        event for event in handler.events
        if event.type == "workspace:changed"
    ]
    assert workspace_events[-1].payload["tool_call_id"] == "call_dynamic"


@pytest.mark.asyncio
async def test_run_replay_slice_uses_replayed_mode_for_tool_execution(tmp_path: Path) -> None:
    manager = SessionManager(tmp_path)
    _create_session(manager, "source")
    _create_session(manager, "replay")
    source_history = manager.history_store("source")
    first_id = source_history.append(
        {"kind": "message", "loop_name": "root", "message": {"role": "user", "content": "写计划"}}
    )
    source_history.append(
        {
            "kind": "mode_change",
            "loop_name": "root",
            "data": {"from": "executing", "to": "planning"},
        }
    )
    source_history.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {
                "role": "assistant",
                "content": "写入计划",
                "tool_calls": [
                    {
                        "id": "call_plan",
                        "type": "function",
                        "function": {"name": "file:Write", "arguments": "{}"},
                    }
                ],
            },
        }
    )
    source_history.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {
                "role": "tool",
                "tool_call_id": "call_plan",
                "name": "Write",
                "content": "ok",
            },
        }
    )
    provider = _WorkspaceChangingProvider()
    registry = ToolRegistry()
    registry.register(provider)

    await run_replay_slice(
        session_manager=manager,
        tool_registry=registry,
        session_id="replay",
        user_message="写计划",
        replay_state={
            "source_session_id": "source",
            "status": "replay",
            "speed": 5,
            "next_source_entry_id": first_id,
        },
        event_handler=_CollectingHandler(),
    )

    assert provider.modes == ["planning"]


@pytest.mark.asyncio
async def test_run_replay_slice_carries_mode_across_turns(tmp_path: Path) -> None:
    manager = SessionManager(tmp_path)
    _create_session(manager, "source")
    _create_session(manager, "replay")
    source_history = manager.history_store("source")
    first_id = source_history.append(
        {"kind": "message", "loop_name": "root", "message": {"role": "user", "content": "进入规划"}}
    )
    source_history.append(
        {
            "kind": "mode_change",
            "loop_name": "root",
            "data": {"from": "executing", "to": "planning"},
        }
    )
    second_id = source_history.append(
        {"kind": "message", "loop_name": "root", "message": {"role": "user", "content": "写计划"}}
    )
    source_history.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {
                "role": "assistant",
                "content": "写入计划",
                "tool_calls": [
                    {
                        "id": "call_plan",
                        "type": "function",
                        "function": {"name": "file:Write", "arguments": "{}"},
                    }
                ],
            },
        }
    )
    provider = _WorkspaceChangingProvider()
    registry = ToolRegistry()
    registry.register(provider)
    state = await run_replay_slice(
        session_manager=manager,
        tool_registry=registry,
        session_id="replay",
        user_message="进入规划",
        replay_state={
            "source_session_id": "source",
            "status": "replay",
            "speed": 5,
            "mode": "executing",
            "next_source_entry_id": first_id,
        },
        event_handler=_CollectingHandler(),
    )

    await run_replay_slice(
        session_manager=manager,
        tool_registry=registry,
        session_id="replay",
        user_message="写计划",
        replay_state=state or {},
        event_handler=_CollectingHandler(),
    )

    assert state is not None
    assert state["mode"] == "planning"
    assert state["next_source_entry_id"] == second_id
    assert provider.modes == ["planning"]


@pytest.mark.asyncio
async def test_run_replay_slice_ask_user_answer_event_carries_entry_and_answer(tmp_path: Path) -> None:
    """回放重发的作答事件与实时一致：带回放写入的条目 id 和作答数据（#3071）。"""
    manager = SessionManager(tmp_path)
    _create_session(manager, "source")
    _create_session(manager, "replay")
    source_history = manager.history_store("source")
    first_id = source_history.append(
        {"kind": "message", "loop_name": "root", "message": {"role": "user", "content": "历史提问"}}
    )
    source_history.append(
        {"kind": "message", "loop_name": "root", "message": {"role": "assistant", "content": "请选一个方案"}}
    )
    answer = {"tool_call_id": "call_ask", "answers": {"0": {"selected": [1]}}}
    source_history.append({"kind": "ask_user_answer", "loop_name": "root", "data": answer})
    state = {
        "source_session_id": "source",
        "status": "replay",
        "speed": 5,
        "next_source_entry_id": first_id,
    }

    handler = _CollectingHandler()
    await run_replay_slice(
        session_manager=manager,
        tool_registry=ToolRegistry(),
        session_id="replay",
        user_message="现场提问",
        replay_state=state,
        event_handler=handler,
    )

    replayed_answer_ids = [
        entry["id"]
        for entry in manager.history_store("replay").entries()
        if entry.get("kind") == "ask_user_answer"
    ]
    assert len(replayed_answer_ids) == 1
    events = [event for event in handler.events if event.type == "loop:ask_user_answer"]
    assert len(events) == 1
    assert events[0].payload["tool_call_id"] == "call_ask"
    assert events[0].payload["entry_id"] == replayed_answer_ids[0]
    assert events[0].payload["answer_data"] == answer


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["message", "tool_result"])
@pytest.mark.parametrize("failed", [False, True], ids=["business-error-field", "explicit-failure"])
async def test_recorded_tool_status_is_preserved_in_replay_events(tmp_path, kind, failed):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock
    from blade_agent.host.orchestrator.replay import _execute_recorded_tools, _tool_results_by_call_id

    content = '{"error":0.25}'
    entry = ({"kind": "message", "message": {"role": "tool", "tool_call_id": "call", "content": content, "_error": failed}}
        if kind == "message" else {"kind": "tool_result", "data": {"tool_call_id": "call", "content": content, "is_error": failed}})
    handler = _CollectingHandler()
    await _execute_recorded_tools(
        tool_registry=SimpleNamespace(resolve_from_llm=lambda name: name, call_tool=AsyncMock(return_value=ToolResult(output="executed"))),
        session_manager=SimpleNamespace(), session_id="replay",
        message={"tool_calls": [{"id": "call", "function": {"name": "Read", "arguments": "{}"}}]},
        tool_results_by_id=_tool_results_by_call_id([entry]), mode="executing", event_handler=handler,
        workspace_context=SimpleNamespace(tool_cwd="/workspace", host_path=tmp_path, runtime_home="/root"),
    )
    event = next(event for event in handler.events if event.type == "tool:result:done")
    assert event.payload["content"] == content
    assert event.payload["is_error"] is failed
