from __future__ import annotations

import asyncio
import contextlib
import re
import shutil
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

import blade_agent.host._engine_helpers as helpers_module
import blade_agent.host._engine_fork_helper as fork_helper_module
import blade_agent.host._engine_memory as engine_memory_module
import blade_agent.host.engine as engine_module
from blade_agent.core.runtime.types import AgentLoopResult, ToolCallContext
from blade_agent.core.tracing import TracingLLMClient
from blade_agent.host.engine import Engine
from blade_agent.host.llm import EngineConfig
from blade_agent.host.memory import MemoryManagerResult
from blade_agent.host.orchestrator import ChatResult, PromptBuildResult
from blade_agent.host.tool_host.fork import ForkRequest
from blade_agent.host.skills import SkillRegistry

from tests.test_orchestrator_chat import (
    _RecordingChatOrchestrator,
    _RecordingEventHandler,
    _RecordingTracingProvider,
    _StubLLM,
)
from tests.test_memory_service import FakeMem0Client
from tests._helpers import make_skill_disk_path


class _FileOnlyRuntime:
    def get_capabilities(self) -> set[str]:
        return {"filesystem"}

    def command_runner_for_session(self, session_id: str):
        del session_id
        return None

    def file_system_for_session(self, session_id: str):
        del session_id
        return object()

    def skill_runner_for_session(self, session_id: str):
        del session_id
        return None

    def background_manager_for_session(self, session_id: str):
        del session_id
        return None

    def drop_session(self, session_id: str) -> None:
        del session_id

    async def drop_session_async(self, session_id: str) -> None:
        del session_id

    async def reap_orphans_async(self) -> None:
        return None


def _write_skill_doc(skills_dir: Path, dir_name: str | Path, title: str, description: str) -> None:
    skill_dir = skills_dir / dir_name
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text(
        f"---\nname: {title}\ndescription: {description}\n---\nbody\n",
        encoding="utf-8",
    )


def test_with_parent_fork_tool_call_id_supports_raw_and_wrapped_entries() -> None:
    raw_entry = {"role": "assistant", "content": "完成"}
    wrapped_entry = {"kind": "message", "message": {"role": "assistant", "content": "完成"}}

    enriched_raw = helpers_module._with_parent_fork_tool_call_id(raw_entry, "fork-1")
    enriched_wrapped = helpers_module._with_parent_fork_tool_call_id(wrapped_entry, "fork-1")

    assert enriched_raw["_parent_fork_tool_call_id"] == "fork-1"
    assert enriched_wrapped["message"]["_parent_fork_tool_call_id"] == "fork-1"
    assert "_parent_fork_tool_call_id" not in raw_entry
    assert "_parent_fork_tool_call_id" not in wrapped_entry["message"]


@pytest.mark.asyncio
async def test_engine_assembles_services_and_delegates_chat(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.delenv("BRAVE_SEARCH_API_KEY", raising=False)
    monkeypatch.delenv("JINA_API_KEY", raising=False)

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        kwargs["on_entry"]({"role": "assistant", "content": "assistant"})
        return AgentLoopResult(output="engine-output", turns_used=1)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        memory_client=FakeMem0Client(),
    )
    session_id = engine.create_session("intent")

    result = await engine.chat(session_id, "hello", model_override="chat-model")

    assert result.output == "engine-output"
    assert result.model == "chat-model"
    assert set(engine.tool_registry.provider_names()) == {
        "builtin",
        "bash",
        "file_ops",
        "fork",
        "skill",
    }


def test_engine_wraps_llm_with_tracing_client_when_provider_available(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    tracing_provider = _RecordingTracingProvider()
    monkeypatch.setattr(engine_module, "create_tracing_provider", lambda: tracing_provider)

    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        memory_client=FakeMem0Client(),
    )

    assert isinstance(engine._llm, TracingLLMClient)
    assert engine._tracing_provider is tracing_provider
    assert engine.chat_orchestrator._llm is engine._llm
    assert engine.chat_orchestrator._tracing_provider is tracing_provider


def test_engine_plan_trackers_are_scoped_per_session(tmp_path: Path) -> None:
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )
    session_id_1 = engine.create_session("intent-1")
    session_id_2 = engine.create_session("intent-2")
    tracker_1 = object()
    tracker_2 = object()

    engine.set_plan_tracker(session_id_1, tracker_1)
    engine.set_plan_tracker(session_id_2, tracker_2)

    assert engine._get_plan_tracker(session_id_1) is tracker_1
    assert engine._get_plan_tracker(session_id_2) is tracker_2

    engine.set_plan_tracker(session_id_1, None)

    assert engine._get_plan_tracker(session_id_1) is None
    assert engine._get_plan_tracker(session_id_2) is tracker_2


@pytest.mark.asyncio
async def test_spawn_fork_agent_uses_request_max_turns_and_propagates_finish_reason(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    captured: dict[str, Any] = {}
    child_entries: list[tuple[str, dict[str, Any]]] = []

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured.update(kwargs)
        return AgentLoopResult(
            output="child summary",
            turns_used=5,
            finish_reason="max_turns",
        )

    monkeypatch.setattr(fork_helper_module, "agent_loop", fake_agent_loop)

    session_info = SimpleNamespace(template_id="default")
    session_manager = SimpleNamespace(
        index=SimpleNamespace(get=lambda session_id: session_info if session_id == "session-1" else None),
        get_session_config=lambda session_id: SimpleNamespace(model="session-model", enable_thinking=True),
        user_workspace=lambda session_id: tmp_path,
        sandbox_workspace_for_session=lambda session_id: tmp_path,
        context_builder=lambda session_id: SimpleNamespace(build_llm_context=lambda: []),
        mode_manager=SimpleNamespace(
            get_spec=lambda mode: SimpleNamespace(id=mode, title="执行模式", prompt="", tool_filter=None)
        ),
    )
    prompt_builder = SimpleNamespace(
        build_prompt=lambda **kwargs: PromptBuildResult(system_prompt="system prompt", user_message_injections=())
    )
    tool_registry = SimpleNamespace(
        to_llm_schema=lambda: [],
        call_tool=object(),
        resolve_from_llm=lambda name: name,
        list_tools=lambda: [],
    )
    request = ForkRequest(
        description="子任务",
        prompt="处理日志",
        skill_id=None,
        context=ToolCallContext(
            session_id="session-1",
            loop_name="root",
            cwd=str(tmp_path),
            mode="executing",
            max_turns=9,
        ),
        tool_registry=tool_registry,
        max_turns=9,
    )

    result = await fork_helper_module.spawn_fork_agent(
        request=request,
        session_manager=session_manager,
        skill_registry=SimpleNamespace(get_body=lambda skill_id: ""),
        prompt_builder=prompt_builder,
        llm=_StubLLM(),
        event_handler=None,
        on_entry=lambda loop_name, entry: child_entries.append((loop_name, entry)),
    )

    assert captured["max_turns"] == 9
    assert captured["context"].max_turns == 9
    assert captured["pause_on_tools"] == {"builtin:AskUserQuestion"}
    assert captured["on_entry"] is not None
    assert captured["history"][-1]["role"] == "user"
    assert "你是一个子智能体" in captured["history"][-1]["content"]
    assert "用户不会直接看到" in captured["history"][-1]["content"]
    assert "必须调用 AskUserQuestion 工具" in captured["history"][-1]["content"]
    assert captured["history"][-1]["content"].endswith("处理日志")
    assert result.output == "child summary"
    assert result.metadata == {"finish_reason": "max_turns"}
    assert child_entries == []


@pytest.mark.asyncio
async def test_spawn_fork_agent_appends_child_pause_entry_when_child_pauses(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    history_entries: list[dict[str, Any]] = []

    class _HistoryStore:
        def append(self, entry: dict[str, Any], *, branch_tip: str | None = None) -> str:
            del branch_tip
            history_entries.append(entry)
            return str(len(history_entries))

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        return AgentLoopResult(
            output="",
            turns_used=1,
            finish_reason="paused",
            pause_tool={
                "name": "builtin:AskUserQuestion",
                "tool_call_id": "ask-child-1",
                "arguments": {"questions": [{"question": "订单编号是什么？"}]},
            },
        )

    monkeypatch.setattr(fork_helper_module, "agent_loop", fake_agent_loop)

    session_info = SimpleNamespace(template_id="default", user_id="user-1")
    session_manager = SimpleNamespace(
        index=SimpleNamespace(get=lambda session_id: session_info if session_id == "session-1" else None),
        get_session_config=lambda session_id: SimpleNamespace(model="session-model", enable_thinking=True),
        user_workspace=lambda session_id: tmp_path,
        sandbox_workspace_for_session=lambda session_id: tmp_path,
        context_builder=lambda session_id: SimpleNamespace(build_llm_context=lambda: []),
        mode_manager=SimpleNamespace(
            get_spec=lambda mode: SimpleNamespace(id=mode, title="执行模式", prompt="", tool_filter=None)
        ),
        history_store=lambda session_id: _HistoryStore(),
    )
    prompt_builder = SimpleNamespace(
        build_prompt=lambda **kwargs: PromptBuildResult(system_prompt="system prompt", user_message_injections=())
    )
    tool_registry = SimpleNamespace(
        to_llm_schema=lambda: [],
        call_tool=object(),
        resolve_from_llm=lambda name: name,
        list_tools=lambda: [],
        list_runtime_names=lambda: [],
    )
    request = ForkRequest(
        description="子任务",
        prompt="处理日志",
        skill_id=None,
        context=ToolCallContext(
            session_id="session-1",
            loop_name="root",
            cwd=str(tmp_path),
            mode="executing",
            max_turns=9,
        ),
        tool_registry=tool_registry,
        max_turns=9,
        parent_tool_call_id="fork-call-1",
    )

    result = await fork_helper_module.spawn_fork_agent(
        request=request,
        session_manager=session_manager,
        skill_registry=SimpleNamespace(get_body=lambda skill_id: ""),
        prompt_builder=prompt_builder,
        llm=_StubLLM(),
        event_handler=None,
        on_entry=lambda loop_name, entry: None,
    )

    assert result.pause is not None
    assert any(
        entry.get("kind") == "child_pause"
        and entry.get("loop_name") == "root"
        and entry.get("data", {}).get("child_pause_tool_call_id") == "ask-child-1"
        and entry.get("data", {}).get("parent_fork_tool_call_id") == "fork-call-1"
        for entry in history_entries
    )


@pytest.mark.asyncio
async def test_engine_persists_askuser_answer_before_chat(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        kwargs["on_entry"]({"role": "assistant", "content": "assistant"})
        return AgentLoopResult(output="engine-output", turns_used=1)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )
    session_id = engine.create_session("intent")

    await engine.chat(
        session_id,
        "hello",
        askuser_answer={"tool_call_id": "ask-1", "answer": "yes"},
    )

    entries = engine.session_manager.history_store(session_id).entries()
    assert [entry["kind"] for entry in entries] == [
        "ask_user_answer",
        "message",
        "message",
    ]
    assert entries[0]["data"] == {"tool_call_id": "ask-1", "answer": "yes"}


@pytest.mark.asyncio
async def test_engine_queues_and_finalizes_title_and_memory(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    captured: dict[str, Any] = {}

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        kwargs["on_entry"]({"role": "assistant", "content": "assistant-output"})
        return AgentLoopResult(output="assistant-output", turns_used=1)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)
    monkeypatch.setattr(helpers_module, "is_low_value_session", lambda all_msgs: False)
    monkeypatch.setattr(
        helpers_module,
        "detect_skill_from_messages",
        lambda messages: "skill/demo",
    )

    async def fake_maybe_title(
        llm: Any,
        profile: Any,
        first_user_input: str,
        first_assistant_output: str,
        *,
        conversation_excerpt: str = "",
        trace_context: dict[str, str] | None = None,
    ) -> str:
        captured["title_trace_context"] = trace_context
        captured["conversation_excerpt"] = conversation_excerpt
        return "生成标题"

    monkeypatch.setattr(engine_module, "maybe_generate_session_title", fake_maybe_title)

    async def fake_memory_manager_run(self, context):
        captured["memory_manager_llm"] = self._llm
        captured["memory_manager_context"] = context
        return MemoryManagerResult(actions=[{"tool": "finish"}], finish_reason="done", tool_calls=1)

    monkeypatch.setattr(
        engine_memory_module.MemoryManagerAgent,
        "run",
        fake_memory_manager_run,
    )
    tracing_provider = _RecordingTracingProvider()
    monkeypatch.setattr(engine_module, "create_tracing_provider", lambda: tracing_provider)

    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        memory_client=FakeMem0Client(),
    )
    session_id = engine.create_session("")

    await engine.chat(session_id, "hello")
    assert engine.take_pending_session_title(session_id) is None

    await engine.chat(session_id, "second")
    assert engine.take_pending_session_title(session_id) is None

    await engine.chat(session_id, "third")

    pending_title = engine.take_pending_session_title(session_id)
    pending_memory = engine.take_pending_memory_extraction(session_id, force=True)

    assert pending_title is not None
    assert pending_title["first_user_input"] == "hello"
    assert pending_title["first_assistant_output"] == "assistant-output"
    assert "conversation_excerpt" in pending_title
    assert "用户：hello" in pending_title["conversation_excerpt"]
    assert "用户：third" in pending_title["conversation_excerpt"]
    assert set(pending_title["trace_context"]) == {
        "X-Trace-Chat-Run-Id",
        "X-Trace-Loop-Name",
        "X-Trace-Session-Id",
    }
    assert pending_title["trace_context"]["X-Trace-Loop-Name"] == "root"
    assert pending_title["trace_context"]["X-Trace-Session-Id"] == session_id
    assert pending_memory == {
        "messages": [
            {"role": "user", "content": "hello"},
            {"role": "assistant", "content": "assistant-output"},
            {"role": "user", "content": "second"},
            {"role": "assistant", "content": "assistant-output"},
            {"role": "user", "content": "third"},
            {"role": "assistant", "content": "assistant-output"},
        ],
        "user_id": None,
        "skill_name": "skill/demo",
        "solution_id": None,
        "biz_role_id": None,
        "trace_context": pending_memory["trace_context"],
        "last_user_message_at": pending_memory["last_user_message_at"],
        "force_review": False,
    }
    assert pending_memory["trace_context"] == pending_title["trace_context"]

    await engine.finalize_pending_session_title(session_id, pending_title)
    await engine.finalize_pending_memory_extraction(session_id, pending_memory)

    assert engine.get_session(session_id).intent == "生成标题"
    assert captured["title_trace_context"] == pending_title["trace_context"]
    assert captured["conversation_excerpt"] == pending_title["conversation_excerpt"]
    assert captured["memory_manager_llm"] is engine._llm
    manager_context = captured["memory_manager_context"]
    assert manager_context.session_id == session_id
    assert manager_context.user_id is None
    assert manager_context.biz_role_owner is None
    assert manager_context.skill_names == ("skill/demo",)
    assert list(manager_context.messages) == pending_memory["messages"]
    assert engine._memory_store is not None


def test_auto_title_user_count_and_excerpt_helpers() -> None:
    from blade_agent.host._engine_helpers import (
        AUTO_TITLE_AFTER_USER_MESSAGES,
        build_auto_title_conversation_excerpt,
        count_user_message_entries,
    )

    entries: list[dict[str, Any]] = [
        {"kind": "message", "message": {"role": "user", "content": "hi"}},
        {"kind": "message", "message": {"role": "assistant", "content": "hey"}},
        {"kind": "message", "message": {"role": "user", "content": "real task"}},
    ]
    assert AUTO_TITLE_AFTER_USER_MESSAGES == 3
    assert count_user_message_entries(entries) == 2
    full_turn = entries + [
        {"kind": "message", "message": {"role": "assistant", "content": "done"}},
    ]
    excerpt = build_auto_title_conversation_excerpt(full_turn)
    assert "用户：hi" in excerpt
    assert "用户：real task" in excerpt


def test_engine_registers_tool_providers_by_capability(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.delenv("BRAVE_SEARCH_API_KEY", raising=False)
    monkeypatch.delenv("JINA_API_KEY", raising=False)

    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        execution_runtime=_FileOnlyRuntime(),
    )

    assert engine.tool_registry.provider_names() == ["builtin", "fork"]


def test_engine_create_session_uses_timestamped_short_id(tmp_path: Path) -> None:
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )

    session_id = engine.create_session("intent")

    assert re.fullmatch(r"\d{4}-\d{4}-[a-z0-9]{4}", session_id)


def test_engine_get_tasks_reads_plan_status_history(tmp_path: Path) -> None:
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )
    session_id = engine.create_session("intent")
    history = engine.session_manager.history_store(session_id)
    history.append(
        {
            "kind": "plan_status",
            "loop_name": "root",
            "data": {
                "plan_yaml": (
                    "title: demo\n"
                    "objective: ship it\n"
                    "steps:\n"
                    "  - label: first step\n"
                    "    status: running\n"
                ),
                "statuses": {"1": "running"},
            },
        }
    )

    assert engine.get_tasks(session_id) == [
        {
            "id": "1",
            "goal": "first step",
            "skills": [],
            "depends_on": [],
            "status": "in_progress",
            "result_summary": "",
            "number": "1",
        }
    ]


@pytest.mark.asyncio
async def test_engine_exit_planning_mode_emits_task_sync_and_persists_plan_status(
    tmp_path: Path,
) -> None:
    handler = _RecordingEventHandler()
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        event_handler=handler,
    )
    session_id = engine.create_session("intent")
    user_workspace = engine.session_manager.user_workspace(session_id)
    user_workspace.mkdir(parents=True, exist_ok=True)
    (user_workspace / "PLAN.yaml").write_text(
        "title: demo\nobjective: ship it\nsteps:\n  - label: first step\n",
        encoding="utf-8",
    )
    engine.enter_planning_mode(session_id)

    result = await engine.exit_planning_mode(session_id)
    entries = engine.session_manager.history_store(session_id).entries()

    assert result["task_count"] == 1
    assert [entry.get("kind") for entry in entries] == [
        "mode_change",
        "plan_status",
        "planning_summary",
        "mode_change",
    ]
    assert entries[-1]["data"] == {"from": "planning", "to": "executing"}
    task_event = next(event for event in handler.events if event.type == "task:synced")
    assert task_event.payload["tasks"] == [
        {
            "id": "1",
            "goal": "first step",
            "skills": [],
            "depends_on": [],
            "status": "pending",
            "result_summary": "",
            "number": "1",
        }
    ]


def test_engine_delete_session_stops_chat_before_removing_session(tmp_path: Path) -> None:
    orchestrator = _RecordingChatOrchestrator()
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        chat_orchestrator=orchestrator,
    )
    session_id = engine.create_session("intent")

    deleted = engine.delete_session(session_id)

    assert deleted is True
    assert orchestrator.stop_calls == [session_id]
    assert engine.get_session(session_id) is None


@pytest.mark.asyncio
async def test_engine_background_completion_triggers_chat_when_idle(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )
    session_id = engine.create_session("intent")
    handler = _RecordingEventHandler()
    engine._session_event_handlers[session_id] = handler
    calls: list[tuple[str, str, Any]] = []

    async def fake_chat(
        session_id_arg: str,
        message: Any,
        *,
        event_handler: Any = None,
        **kwargs: Any,
    ) -> ChatResult:
        del kwargs
        calls.append((session_id_arg, str(message), event_handler))
        return ChatResult(output="ok", status="completed", duration_ms=0, mode="executing")

    monkeypatch.setattr(engine, "chat", fake_chat)
    monkeypatch.setattr(engine, "take_pending_session_title", lambda session_id_arg: None)
    monkeypatch.setattr(
        engine,
        "take_pending_memory_extraction",
        lambda session_id_arg, **kwargs: None,
    )

    async def _noop_finalize(session_id_arg: str, pending: Any) -> str | None:
        del session_id_arg, pending
        return None

    monkeypatch.setattr(engine, "finalize_pending_session_title", _noop_finalize)
    monkeypatch.setattr(engine, "finalize_pending_memory_extraction", _noop_finalize)

    engine._on_background_task_completed(
        session_id,
        {
            "id": "task-1",
            "task_id": "task-1",
            "status": "done",
            "exit_code": 0,
            "command": "sleep 20",
            "description": "长任务",
        },
    )

    await asyncio.sleep(0)

    assert calls == [
        (
            session_id,
            "<system-notification>后台任务 task-1 已完成，状态 done，退出码 0。任务：长任务</system-notification>",
            handler,
        )
    ]


@pytest.mark.asyncio
async def test_engine_background_completion_forces_pending_memory_take(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )
    session_id = engine.create_session("intent")
    memory_calls: list[tuple[str, bool]] = []
    finalized: list[dict[str, str] | None] = []

    async def fake_chat(*args: Any, **kwargs: Any) -> ChatResult:
        del args, kwargs
        return ChatResult(output="ok", status="completed", duration_ms=0, mode="executing")

    def fake_take_memory(session_id_arg: str, *, force: bool = False) -> dict[str, str]:
        memory_calls.append((session_id_arg, force))
        return {"ok": "yes"}

    async def _noop_title(session_id_arg: str, pending: Any) -> str | None:
        del session_id_arg, pending
        return None

    async def fake_finalize_memory(session_id_arg: str, pending: dict[str, str] | None) -> None:
        del session_id_arg
        finalized.append(pending)

    monkeypatch.setattr(engine, "chat", fake_chat)
    monkeypatch.setattr(engine, "take_pending_session_title", lambda session_id_arg: None)
    monkeypatch.setattr(engine, "take_pending_memory_extraction", fake_take_memory)
    monkeypatch.setattr(engine, "finalize_pending_session_title", _noop_title)
    monkeypatch.setattr(engine, "finalize_pending_memory_extraction", fake_finalize_memory)

    engine._on_background_task_completed(
        session_id,
        {
            "id": "task-1",
            "task_id": "task-1",
            "status": "done",
            "command": "sleep 20",
        },
    )

    await engine._background_wakeup_tasks[session_id]

    assert memory_calls == [(session_id, True)]
    assert finalized == [{"ok": "yes"}]


@pytest.mark.asyncio
async def test_engine_background_completion_does_not_trigger_chat_when_running(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )
    session_id = engine.create_session("intent")
    calls: list[Any] = []

    async def fake_chat(*args: Any, **kwargs: Any) -> ChatResult:
        calls.append((args, kwargs))
        return ChatResult(output="ok", status="completed", duration_ms=0, mode="executing")

    monkeypatch.setattr(engine, "chat", fake_chat)

    running_task = asyncio.create_task(asyncio.sleep(60))
    engine.chat_orchestrator.running_tasks[session_id] = running_task
    try:
        engine._on_background_task_completed(
            session_id,
            {
                "id": "task-1",
                "task_id": "task-1",
                "status": "done",
                "command": "sleep 20",
            },
        )

        await asyncio.sleep(0)

        assert calls == []
    finally:
        running_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await running_task
        engine.chat_orchestrator.running_tasks.pop(session_id, None)


def test_engine_create_session_syncs_builtin_skills(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    builtin_dir = tmp_path / "builtin_skills"
    builtin_skill_dir = builtin_dir / make_skill_disk_path("builtin", "demo")
    builtin_skill_dir.mkdir(parents=True)
    (builtin_skill_dir / "SKILL.md").write_text(
        "---\nname: demo\ndescription: 示例技能\n---\nbody\n",
        encoding="utf-8",
    )
    (builtin_dir / ".hidden-skill").mkdir()
    (builtin_dir / "README.md").write_text("ignored\n", encoding="utf-8")

    monkeypatch.setattr(
        "blade_agent.host._engine_helpers.resolve_builtin_skills_dir",
        lambda: builtin_dir,
    )

    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )

    session_id = engine.create_session("intent")
    session_skills_dir = engine.session_manager.user_workspace(session_id) / ".agent" / "skills"

    assert (session_skills_dir / make_skill_disk_path("builtin", "demo") / "SKILL.md").is_file()
    assert not (session_skills_dir / ".hidden-skill").exists()
    assert not (session_skills_dir / "README.md").exists()


def test_engine_skill_stats_and_session_skills_use_skill_id(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    builtin_dir = tmp_path / "builtin_skills"
    local_dir = tmp_path / "skills"
    _write_skill_doc(
        builtin_dir,
        make_skill_disk_path("builtin", "skill-registry"),
        "Skill Registry 探索指南",
        "内置技能",
    )
    _write_skill_doc(
        local_dir,
        make_skill_disk_path("builtin", "skill-registry"),
        "Skill Registry 探索指南",
        "内置技能",
    )

    monkeypatch.setattr(
        "blade_agent.host._engine_helpers.resolve_builtin_skills_dir",
        lambda: builtin_dir,
    )

    engine = Engine(
        local_dir,
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        skill_registry=SkillRegistry(local_dir, registry_url=""),
    )
    session_id = engine.create_session("intent")
    session_skill_path = (
        engine.session_manager.user_workspace(session_id)
        / ".agent"
        / "skills"
        / make_skill_disk_path("builtin", "skill-registry")
        / "SKILL.md"
    )
    local_skill_path = local_dir / make_skill_disk_path("builtin", "skill-registry") / "SKILL.md"

    assert engine.get_skill_stats(session_id) == {
        "loaded_skill_count": 1,
        "loaded_skill_names": ["builtin/skill-registry"],
        "remote_configured": False,
        "remote_connected": False,
        "installed_skill_count": 0,
    }
    assert engine.list_session_skills(session_id) == [
        {
            "skill_id": "builtin/skill-registry",
            "display_name": "Skill Registry 探索指南",
            "dir_name": "builtin/skill-registry",
            "description": "内置技能",
            "path": str(session_skill_path),
            "references": [],
            "local": True,
        }
    ]
    assert engine.list_skills() == [
        {
            "skill_id": "builtin/skill-registry",
            "display_name": "Skill Registry 探索指南",
            "dir_name": "builtin/skill-registry",
            "description": "内置技能",
            "path": str(local_skill_path),
            "references": [],
            "local": True,
        }
    ]
    assert engine.search_skills("builtin/skill-registry") == [
        {
            "skill_id": "builtin/skill-registry",
            "display_name": "Skill Registry 探索指南",
            "dir_name": "builtin/skill-registry",
            "description": "内置技能",
            "local": True,
        }
    ]


def test_resolve_builtin_skills_dir_from_git_root(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    repo_root = tmp_path / "repo"
    helpers_file = repo_root / "host" / "src" / "blade_agent" / "host" / "_engine_helpers.py"
    helpers_file.parent.mkdir(parents=True)
    helpers_file.write_text("", encoding="utf-8")
    (repo_root / ".git").write_text("gitdir: /tmp/worktree\n", encoding="utf-8")
    builtin_dir = repo_root / "core" / "builtin_skills"
    builtin_dir.mkdir(parents=True)

    monkeypatch.setattr(helpers_module, "__file__", str(helpers_file))

    assert helpers_module.resolve_builtin_skills_dir() == builtin_dir


@pytest.mark.asyncio
async def test_engine_chat_does_not_resync_builtin_skills_for_existing_session(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    builtin_dir = tmp_path / "builtin_skills"
    builtin_skill_dir = builtin_dir / make_skill_disk_path("builtin", "demo")
    builtin_skill_dir.mkdir(parents=True)
    builtin_skill_file = builtin_skill_dir / "SKILL.md"
    builtin_skill_file.write_text(
        "---\nname: demo\ndescription: 初版技能\n---\nbody\n",
        encoding="utf-8",
    )

    monkeypatch.setattr(
        "blade_agent.host._engine_helpers.resolve_builtin_skills_dir",
        lambda: builtin_dir,
    )

    orchestrator = _RecordingChatOrchestrator()
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        chat_orchestrator=orchestrator,
    )
    session_id = engine.create_session("intent")
    session_skill_file = (
        engine.session_manager.user_workspace(session_id)
        / ".agent"
        / "skills"
        / make_skill_disk_path("builtin", "demo")
        / "SKILL.md"
    )
    assert "初版技能" in session_skill_file.read_text(encoding="utf-8")

    builtin_skill_file.write_text(
        "---\nname: demo\ndescription: 新版技能\n---\nbody\n",
        encoding="utf-8",
    )
    shutil.rmtree(session_skill_file.parent)

    await engine.chat(session_id, "hello")

    assert not session_skill_file.exists()
    assert orchestrator.calls[0][0].session_id == session_id
