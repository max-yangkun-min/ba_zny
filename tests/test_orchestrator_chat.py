from __future__ import annotations

import asyncio
import contextlib
import re
import shutil
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

import blade_agent.host.engine as engine_module
import blade_agent.host._engine_helpers as helpers_module
from blade_agent.core.events import Event
from blade_agent.core.protocols.execution import EditResult, GrepMatch, LsEntry, ReadResult, WriteResult
from blade_agent.core.runtime.types import AgentLoopResult, LLMRequestConfig, ToolSpec
from blade_agent.core.tracing import TracingLLMClient
from blade_agent.host.engine import Engine
from blade_agent.host.llm import EngineConfig
from blade_agent.host.orchestrator import (
    ChatOrchestrator,
    ChatRequest,
    ChatResult,
    PromptBuildResult,
    PromptLayer,
)
from blade_agent.host.sessions import ModePolicy, SessionConfig, SessionStatus
from blade_agent.host.skills import SkillRegistry


@dataclass
class _SessionInfo:
    id: str
    intent: str = ""
    status: SessionStatus = SessionStatus.CREATED
    created_at: datetime = datetime.now(timezone.utc)
    updated_at: datetime = datetime.now(timezone.utc)
    plan_summary: str | None = None
    user_id: str | None = "user-1"
    entry_type: str | None = None


class _RecordingEventHandler:
    def __init__(self) -> None:
        self.events: list[Event] = []

    def on_event(self, event: Event) -> None:
        self.events.append(event)


class _RecordingHistoryStore:
    def __init__(self) -> None:
        self.entries: list[dict[str, Any]] = []
        self.append_calls: list[tuple[dict[str, Any], str | None]] = []

    def append(self, entry: dict[str, Any], *, branch_tip: str | None = None) -> str:
        self.append_calls.append((entry, branch_tip))
        self.entries.append(entry)
        return str(len(self.entries))

    @property
    def active_branch(self) -> str | None:
        if not self.entries:
            return None
        return str(len(self.entries))


class _RecordingContextBuilder:
    def __init__(self, history: list[dict[str, Any]]) -> None:
        self.history = history
        self.calls: list[str | None] = []

    def build_llm_context(self, *, branch_tip: str | None = None) -> list[dict[str, Any]]:
        self.calls.append(branch_tip)
        return list(self.history)


class _RecordingIndex:
    def __init__(self, session_info: _SessionInfo) -> None:
        self._session_info = session_info
        self.status_updates: list[tuple[str, SessionStatus]] = []

    def get(self, session_id: str) -> _SessionInfo | None:
        return self._session_info if session_id == self._session_info.id else None

    def update_status(
        self,
        session_id: str,
        status: SessionStatus,
        *,
        plan_summary: str | None = None,
    ) -> None:
        del plan_summary
        self.status_updates.append((session_id, status))


class _RecordingModeManager:
    def __init__(self, mode: str = "executing") -> None:
        self.mode = mode
        self.policy = ModePolicy(allowed_providers={"builtin"}, max_turns=7)
        self.resolve_calls: list[Any] = []

    def get_policy(self, mode: str) -> ModePolicy:
        assert mode == self.mode
        return self.policy

    def resolve_loop_params(self, policy: ModePolicy, tool_registry: Any) -> dict[str, Any]:
        self.resolve_calls.append((policy, tool_registry))
        return {
            "allowed_tools": {"builtin:AskUserQuestion"},
            "pause_on_tools": None,
            "max_turns": 7,
            "require_exit_tool": False,
        }


class _RecordingSessionManager:
    def __init__(self, tmp_path: Path, *, mode: str = "executing") -> None:
        self.index = _RecordingIndex(_SessionInfo(id="session-1"))
        self.mode_manager = _RecordingModeManager(mode=mode)
        self._history_store = _RecordingHistoryStore()
        self._context_builder = _RecordingContextBuilder(
            [{"role": "assistant", "content": "existing-history"}]
        )
        self.mode_calls: list[str | None] = []
        self._session_dir = tmp_path / "session-1"
        self._session_dir.mkdir(parents=True, exist_ok=True)

    def history_store(self, session_id: str) -> _RecordingHistoryStore:
        assert session_id == "session-1"
        return self._history_store

    def context_builder(self, session_id: str) -> _RecordingContextBuilder:
        assert session_id == "session-1"
        return self._context_builder

    def session_dir(self, session_id: str) -> Path:
        assert session_id == "session-1"
        return self._session_dir

    def get_mode(self, session_id: str, *, branch_tip: str | None = None) -> str:
        assert session_id == "session-1"
        self.mode_calls.append(branch_tip)
        return self.mode_manager.mode

    def get_session_config(self, session_id: str) -> SessionConfig:
        assert session_id == "session-1"
        return SessionConfig(model="session-model", enable_thinking=True)


class _ScopedRegistry:
    def __init__(self) -> None:
        self.call_tool = object()

    def to_llm_schema(self) -> list[dict[str, Any]]:
        return [
            {
                "type": "function",
                "function": {
                    "name": "AskUserQuestion",
                    "description": "ask",
                    "parameters": {},
                },
            }
        ]

    def list_tools(self) -> list[ToolSpec]:
        return [
            ToolSpec(
                name="builtin:AskUserQuestion",
                display_name="提问",
                description="ask",
                parameters={},
            )
        ]

    def resolve_from_llm(self, name: str) -> str | None:
        if name == "AskUserQuestion":
            return "builtin:AskUserQuestion"
        return None


class _RecordingToolRegistry:
    def __init__(self) -> None:
        self.subset_calls: list[tuple[set[str] | None, set[str] | None]] = []
        self.scoped = _ScopedRegistry()

    def subset(
        self,
        *,
        include_providers: set[str] | None = None,
        exclude_tools: set[str] | None = None,
    ) -> _ScopedRegistry:
        self.subset_calls.append((include_providers, exclude_tools))
        return self.scoped


class _RecordingPromptBuilder:
    def __init__(self) -> None:
        self.build_calls: list[dict[str, Any]] = []
        self.skill_editor_entry_types: list[str] = []

    def build_tool_guidance(self, tools: list[Any]) -> str:
        assert len(tools) == 1
        return "tool-guidance"

    def build_skills_prompt(self, skills: list[Any]) -> str:
        assert skills == ["skill-a"]
        return "skills-prompt"

    def build_mode_constraint(self, mode: str) -> str:
        assert mode in {"executing", "planning"}
        return "" if mode == "executing" else "planning-constraint"

    def build_date_reminder(self) -> str:
        return "date-reminder"

    def build_auto_search_prompt(self, skills: list[Any]) -> str:
        assert len(skills) == 1
        assert getattr(skills[0], "skill_id", "") == "remote-skill"
        return "auto-search"

    def build_skill_editor_guidance(self, entry_type: str) -> str:
        self.skill_editor_entry_types.append(entry_type)
        return f"guidance:{entry_type}"

    def layer(
        self,
        name: str,
        content: str | None,
        *,
        priority: int | None = None,
        cacheable: bool | None = None,
        transient: bool | None = None,
    ) -> PromptLayer | None:
        text = "" if content is None else str(content).strip()
        if not text:
            return None
        return PromptLayer(
            name=name,
            priority=45 if priority is None else priority,
            content=text,
            cacheable=False if cacheable is None else cacheable,
            transient=False if transient is None else transient,
        )

    def build(self, **kwargs: Any) -> PromptBuildResult:
        self.build_calls.append(kwargs)
        return PromptBuildResult(
            system_prompt="system-prompt",
            user_message_injections=("inject-1", "inject-2"),
            stable_prefix_length=23,
            layers=(),
        )


class _RecordingSkillRegistry:
    def get_session_skills(self, session_dir: Path) -> list[str]:
        assert session_dir.name == "session-1"
        return ["skill-a"]

    def auto_search(self, message: Any, *, session_dir: Path | None = None) -> list[Any]:
        assert message == "hello"
        assert session_dir is not None
        return [
            type("Skill", (), {"local": False, "skill_id": "remote-skill", "name": "remote-skill", "description": "remote"})()
        ]


class _RecordingMemoryStore:
    def __init__(self) -> None:
        self.increment_calls: list[list[int]] = []

    def list_for_injection(self, *, user_id: str | None = None, skill_name: str | None = None, limit: int = 20) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        del skill_name, limit
        assert user_id == "user-1"
        return [], [{"id": 9, "type": "feedback", "content": "memory"}]

    def increment_hit_count(self, ids: list[int]) -> None:
        self.increment_calls.append(ids)


class _StubLLM:
    default_model = "default-model"


class _RecordingTracingProvider:
    def __init__(self) -> None:
        self.chat_starts: list[dict[str, Any]] = []
        self.chat_ends: list[dict[str, Any]] = []
        self.flush_calls = 0

    def on_chat_start(self, **kwargs: Any) -> None:
        self.chat_starts.append(kwargs)

    def on_chat_end(self, **kwargs: Any) -> None:
        self.chat_ends.append(kwargs)

    def on_llm_request(self, **kwargs: Any) -> None:
        del kwargs

    def on_llm_response(self, **kwargs: Any) -> None:
        del kwargs

    def on_llm_error(self, **kwargs: Any) -> None:
        del kwargs

    def on_tool_start(self, **kwargs: Any) -> None:
        del kwargs

    def on_tool_end(self, **kwargs: Any) -> None:
        del kwargs

    def get_extra_headers(self, **kwargs: Any) -> dict[str, str]:
        del kwargs
        return {}

    def flush(self) -> None:
        self.flush_calls += 1


class _RecordingChatOrchestrator:
    def __init__(self) -> None:
        self.calls: list[tuple[ChatRequest, Any]] = []
        self.stop_calls: list[str] = []

    async def chat(
        self,
        request: ChatRequest,
        *,
        event_handler: Any = None,
    ) -> ChatResult:
        self.calls.append((request, event_handler))
        return ChatResult(
            output="ok",
            status="completed",
            duration_ms=0,
            mode="executing",
        )

    def stop(self, session_id: str) -> bool:
        self.stop_calls.append(session_id)
        return False

    def set_event_handler(self, event_handler: Any) -> None:
        del event_handler


@pytest.mark.asyncio
async def test_chat_orchestrator_runs_full_flow(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    captured: dict[str, Any] = {}

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured.update(kwargs)
        kwargs["on_entry"]({"role": "assistant", "content": "assistant-output"})
        return AgentLoopResult(output="final-output", turns_used=2)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    session_manager = _RecordingSessionManager(tmp_path)
    tool_registry = _RecordingToolRegistry()
    prompt_builder = _RecordingPromptBuilder()
    memory_store = _RecordingMemoryStore()
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=tool_registry,
        prompt_builder=prompt_builder,
        skill_registry=_RecordingSkillRegistry(),
        memory_store=memory_store,
    )

    result = await orchestrator.chat(
        ChatRequest(
            session_id="session-1",
            message="hello",
            model_override="override-model",
            thinking_override=False,
            branch_tip="branch-root",
        )
    )

    assert result.output == "final-output"
    assert result.status == "completed"
    assert result.model == "override-model"
    assert result.stable_prefix_length == 23
    assert tool_registry.subset_calls == [
        (
            {"builtin"},
            {"builtin:ListSessions", "builtin:GetSessionHistory"},
        )
    ]
    assert session_manager.index.status_updates == [
        ("session-1", SessionStatus.RUNNING),
        ("session-1", SessionStatus.COMPLETED),
    ]
    assert captured["system_prompt"] == "system-prompt"
    assert captured["history"] == [
        {"role": "assistant", "content": "existing-history"},
        {"role": "user", "content": "inject-1\n\ninject-2\n\nhello"},
    ]
    assert captured["llm_config"] == LLMRequestConfig(
        model="override-model",
        enable_thinking=False,
    )
    assert captured["context"].mode == "executing"
    assert session_manager.mode_calls == ["branch-root"]
    assert session_manager._context_builder.calls == ["branch-root"]
    history_entries = session_manager._history_store.entries
    assert len(history_entries) == 3
    assert history_entries[0] == {
        "kind": "message",
        "loop_name": "root",
        "message": {"role": "user", "content": "hello"},
    }
    assert history_entries[1]["kind"] == "memory_inject"
    assert history_entries[1]["loop_name"] == "root"
    persisted_turn_id = history_entries[1]["data"]["turn_id"]
    assert persisted_turn_id
    assert history_entries[1]["data"]["memory_refs"] == [
        {"id": 9, "content_preview": "memory", "skill_name": None},
    ]
    assert history_entries[2] == {
        "kind": "message",
        "loop_name": "root",
        "message": {"role": "assistant", "content": "assistant-output"},
    }
    append_calls = session_manager._history_store.append_calls
    assert len(append_calls) == 3
    assert append_calls[0] == (
        {
            "kind": "message",
            "loop_name": "root",
            "message": {"role": "user", "content": "hello"},
        },
        "branch-root",
    )
    assert append_calls[1][0]["kind"] == "memory_inject"
    assert append_calls[1][1] == "1"  # branch_tip after user message
    assert append_calls[2] == (
        {
            "kind": "message",
            "loop_name": "root",
            "message": {"role": "assistant", "content": "assistant-output"},
        },
        "2",  # branch_tip after memory_inject
    )
    assert prompt_builder.build_calls[0]["base_prompt"]
    assert memory_store.increment_calls == [[9]]


@pytest.mark.asyncio
async def test_chat_orchestrator_injects_tracing_headers_and_callbacks(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    captured: dict[str, Any] = {}

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured.update(kwargs)
        return AgentLoopResult(output="ok", turns_used=1)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    tracing_provider = _RecordingTracingProvider()
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=_RecordingSessionManager(tmp_path),
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
        memory_store=_RecordingMemoryStore(),
        tracing_provider=tracing_provider,
    )

    result = await orchestrator.chat(ChatRequest(session_id="session-1", message="hello"))

    assert result.status == "completed"
    assert captured["llm_config"].extra_headers is not None
    assert captured["llm_config"].extra_headers["X-Trace-Session-Id"] == "session-1"
    assert captured["llm_config"].extra_headers["X-Trace-Chat-Run-Id"]
    assert captured["llm_config"].extra_headers["X-Trace-Loop-Name"] == "root"
    assert captured["context"].trace_context == captured["llm_config"].extra_headers
    assert tracing_provider.chat_starts == [
        {
            "session_id": "session-1",
            "chat_run_id": captured["llm_config"].extra_headers["X-Trace-Chat-Run-Id"],
            "loop_name": "root",
            "metadata": {"mode": "executing", "model": "session-model"},
        }
    ]
    assert tracing_provider.chat_ends == [
        {
            "session_id": "session-1",
            "chat_run_id": captured["llm_config"].extra_headers["X-Trace-Chat-Run-Id"],
            "loop_name": "root",
            "metadata": {
                "status": "completed",
                "duration_ms": tracing_provider.chat_ends[0]["metadata"]["duration_ms"],
            },
        }
    ]
    assert tracing_provider.flush_calls == 1


@pytest.mark.asyncio
async def test_chat_orchestrator_injects_skill_editor_guidance_layer(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        return AgentLoopResult(output="ok", turns_used=1)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    session_manager = _RecordingSessionManager(tmp_path)
    session_manager.index._session_info.entry_type = "skill_editor:extract_from_history"
    prompt_builder = _RecordingPromptBuilder()
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=prompt_builder,
        skill_registry=_RecordingSkillRegistry(),
        memory_store=_RecordingMemoryStore(),
    )

    await orchestrator.chat(ChatRequest(session_id="session-1", message="hello"))

    assert prompt_builder.skill_editor_entry_types == [
        "skill_editor:extract_from_history"
    ]
    assert orchestrator._tool_registry.subset_calls == [({"builtin"}, None)]
    assert prompt_builder.build_calls[0]["extra_layers"] == [
        PromptLayer(
            name="skill_editor_guidance",
            priority=45,
            content="guidance:skill_editor:extract_from_history",
            cacheable=False,
            transient=False,
        )
    ]


@pytest.mark.asyncio
async def test_chat_orchestrator_returns_interaction_messages(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        kwargs["on_entry"]({"role": "assistant", "content": "assistant-output"})
        kwargs["on_entry"]({"role": "tool", "tool_call_id": "call-1", "content": "tool-output"})
        return AgentLoopResult(output="final-output", turns_used=2)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=_RecordingSessionManager(tmp_path),
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
        memory_store=_RecordingMemoryStore(),
    )

    result = await orchestrator.chat(ChatRequest(session_id="session-1", message="hello"))

    assert result.interaction_messages == (
        {"role": "user", "content": "hello"},
        {"role": "assistant", "content": "assistant-output"},
        {"role": "tool", "tool_call_id": "call-1", "content": "tool-output"},
    )


@pytest.mark.asyncio
async def test_chat_orchestrator_passes_background_completion_callback_into_tool_context(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    captured: dict[str, Any] = {}

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured.update(kwargs)
        return AgentLoopResult(output="ok", turns_used=1)

    def on_bg_complete(session_id: str, status: dict[str, Any]) -> None:
        del session_id, status

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=_RecordingSessionManager(tmp_path),
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
        memory_store=_RecordingMemoryStore(),
        on_bg_complete=on_bg_complete,
    )

    await orchestrator.chat(ChatRequest(session_id="session-1", message="hello"))

    assert captured["context"].on_background_task_completed is on_bg_complete


@pytest.mark.asyncio
async def test_chat_orchestrator_passes_plan_progress_tracker_in_executing_mode(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    captured: dict[str, Any] = {}

    class _FakeTracker:
        def __init__(
            self,
            plan_yaml_path: Path,
            profile: Any,
            event_handler: Any,
            session_id: str,
            llm_factory: Any | None = None,
            history_store: Any | None = None,
            trace_context: dict[str, str] | None = None,
        ) -> None:
            self.plan_yaml_path = plan_yaml_path
            self.profile = profile
            self.event_handler = event_handler
            self.session_id = session_id
            self.llm_factory = llm_factory
            self.history_store = history_store
            self.trace_context = trace_context

        async def finalize(self) -> None:
            return None

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured.update(kwargs)
        return AgentLoopResult(output="ok", turns_used=1)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)
    monkeypatch.setattr("blade_agent.host.orchestrator.chat.PlanProgressTracker", _FakeTracker)

    session_manager = _RecordingSessionManager(tmp_path)
    (session_manager.session_dir("session-1") / "PLAN.yaml").write_text(
        "title: x\nobjective: y\nsteps: []\n",
        encoding="utf-8",
    )
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
        memory_store=_RecordingMemoryStore(),
        plan_progress_profile=SimpleNamespace(model="fast-model"),
    )

    await orchestrator.chat(ChatRequest(session_id="session-1", message="hello"))

    tracker = captured["plan_progress_tracker"]
    assert isinstance(tracker, _FakeTracker)
    assert tracker.plan_yaml_path.name == "PLAN.yaml"
    assert tracker.profile.model == "fast-model"
    assert tracker.session_id == "session-1"
    assert callable(tracker.llm_factory)
    assert tracker.trace_context is None


@pytest.mark.asyncio
async def test_chat_orchestrator_passes_tracing_context_into_plan_progress_tracker(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    captured: dict[str, Any] = {}

    class _FakeTracker:
        def __init__(
            self,
            plan_yaml_path: Path,
            profile: Any,
            event_handler: Any,
            session_id: str,
            llm_factory: Any | None = None,
            history_store: Any | None = None,
            trace_context: dict[str, str] | None = None,
        ) -> None:
            del plan_yaml_path, event_handler, history_store
            captured["profile"] = profile
            captured["session_id"] = session_id
            captured["llm_factory"] = llm_factory
            captured["trace_context"] = trace_context

        async def finalize(self) -> None:
            return None

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        return AgentLoopResult(output="ok", turns_used=1)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)
    monkeypatch.setattr("blade_agent.host.orchestrator.chat.PlanProgressTracker", _FakeTracker)

    session_manager = _RecordingSessionManager(tmp_path)
    (session_manager.session_dir("session-1") / "PLAN.yaml").write_text(
        "title: x\nobjective: y\nsteps: []\n",
        encoding="utf-8",
    )
    tracing_provider = _RecordingTracingProvider()
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
        memory_store=_RecordingMemoryStore(),
        plan_progress_profile=SimpleNamespace(model="fast-model"),
        tracing_provider=tracing_provider,
    )

    await orchestrator.chat(ChatRequest(session_id="session-1", message="hello"))

    assert captured["profile"].model == "fast-model"
    assert captured["session_id"] == "session-1"
    assert captured["trace_context"]["X-Trace-Session-Id"] == "session-1"
    assert captured["trace_context"]["X-Trace-Chat-Run-Id"]
    assert captured["trace_context"]["X-Trace-Loop-Name"] == "root"
    assert isinstance(captured["llm_factory"](captured["profile"]), TracingLLMClient)


@pytest.mark.asyncio
async def test_chat_orchestrator_clears_plan_tracker_on_pre_loop_failure(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    callbacks: list[tuple[str, Any | None]] = []

    class _FakeTracker:
        def __init__(
            self,
            plan_yaml_path: Path,
            profile: Any,
            event_handler: Any,
            session_id: str,
            llm_factory: Any | None = None,
            history_store: Any | None = None,
            trace_context: dict[str, str] | None = None,
        ) -> None:
            del plan_yaml_path, profile, event_handler, history_store, llm_factory, trace_context
            self.session_id = session_id

    class _FailingIndex(_RecordingIndex):
        def update_status(
            self,
            session_id: str,
            status: SessionStatus,
            *,
            plan_summary: str | None = None,
        ) -> None:
            del session_id, status, plan_summary
            raise RuntimeError("status failed")

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.PlanProgressTracker", _FakeTracker)

    session_manager = _RecordingSessionManager(tmp_path)
    session_manager.index = _FailingIndex(_SessionInfo(id="session-1"))
    (session_manager.session_dir("session-1") / "PLAN.yaml").write_text(
        "title: x\nobjective: y\nsteps: []\n",
        encoding="utf-8",
    )
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
        memory_store=_RecordingMemoryStore(),
        plan_progress_profile=SimpleNamespace(model="fast-model"),
        set_plan_tracker=lambda session_id, tracker: callbacks.append((session_id, tracker)),
    )

    with pytest.raises(RuntimeError, match="status failed"):
        await orchestrator.chat(ChatRequest(session_id="session-1", message="hello"))

    assert callbacks[0][0] == "session-1"
    assert isinstance(callbacks[0][1], _FakeTracker)
    assert callbacks[1] == ("session-1", None)


@pytest.mark.asyncio
async def test_chat_orchestrator_passes_planning_mode_into_tool_context(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    captured: dict[str, Any] = {}

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured.update(kwargs)
        return AgentLoopResult(output="ok", turns_used=1)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    session_manager = _RecordingSessionManager(tmp_path, mode="planning")
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
        memory_store=_RecordingMemoryStore(),
    )

    await orchestrator.chat(ChatRequest(session_id="session-1", message="hello"))

    assert captured["context"].mode == "planning"
    assert captured["plan_progress_tracker"] is None


@pytest.mark.asyncio
async def test_chat_orchestrator_emits_pause_tool_name_on_chat_end(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        kwargs["on_entry"]({"role": "assistant", "content": "assistant-output"})
        return AgentLoopResult(
            output="waiting",
            turns_used=1,
            pause_tool={
                "name": "AskUserQuestion",
                "arguments": {"questions": [{"question": "继续吗？"}]},
                "tool_call_id": "call-1",
            },
            finish_reason="paused",
        )

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    session_manager = _RecordingSessionManager(tmp_path)
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
        memory_store=_RecordingMemoryStore(),
    )
    handler = _RecordingEventHandler()

    result = await orchestrator.chat(
        ChatRequest(
            session_id="session-1",
            message="hello",
        ),
        event_handler=handler,
    )

    assert result.status == "paused"
    assert result.pause_tool == {
        "name": "AskUserQuestion",
        "arguments": {"questions": [{"question": "继续吗？"}]},
        "tool_call_id": "call-1",
    }
    assert session_manager.index.status_updates == [
        ("session-1", SessionStatus.RUNNING),
        ("session-1", SessionStatus.WAITING_FOR_INPUT),
    ]
    assert [event.type for event in handler.events] == ["memory:inject:done", "chat:start", "chat:end"]
    inject_event = handler.events[0]
    assert "turn_id" in inject_event.payload
    assert "chat_run_id" in inject_event.payload
    assert inject_event.payload["turn_id"] == session_manager._history_store.entries[1]["data"]["turn_id"]
    assert inject_event.payload["memory_refs"] == [
        {"id": 9, "content_preview": "memory", "skill_name": None},
    ]
    assert handler.events[-1].payload == {
        "status": "paused",
        "duration_ms": handler.events[-1].payload["duration_ms"],
        "pause_tool": "AskUserQuestion",
    }


@pytest.mark.asyncio
async def test_chat_orchestrator_stop_cancels_only_target_session(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    started = asyncio.Event()

    async def blocking_agent_loop(**kwargs: Any) -> AgentLoopResult:
        del kwargs
        started.set()
        await asyncio.Future()
        raise AssertionError("unreachable")

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", blocking_agent_loop)

    session_manager = _RecordingSessionManager(tmp_path)
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
        memory_store=_RecordingMemoryStore(),
    )

    task = asyncio.create_task(
        orchestrator.chat(ChatRequest(session_id="session-1", message="hello"))
    )
    await started.wait()

    assert orchestrator.stop("session-1") is True

    with pytest.raises(asyncio.CancelledError):
        await task

    assert session_manager.index.status_updates[-1] == (
        "session-1",
        SessionStatus.INTERRUPTED,
    )


class _FileOnlyRuntime:
    async def read_file(self, path: str, *, offset: int = 0, limit: int | None = None) -> ReadResult:
        del path, offset, limit
        return ReadResult(content="", checksum="x", total_lines=0)

    async def write_file(self, path: str, content: str) -> WriteResult:
        del content
        return WriteResult(chars_written=0, path=path)

    async def edit_file(self, path: str, old: str, new: str) -> EditResult:
        del old, new
        return EditResult(path=path)

    async def list_directory(self, path: str = ".") -> list[LsEntry]:
        del path
        return []

    async def grep(
        self,
        pattern: str,
        *,
        path: str = ".",
        include: str | None = None,
    ) -> list[GrepMatch]:
        del pattern, path, include
        return []


def _write_skill_doc(skills_dir: Path, dir_name: str, title: str, description: str) -> None:
    skill_dir = skills_dir / dir_name
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text(
        f"---\nname: {title}\ndescription: {description}\n---\nbody\n",
        encoding="utf-8",
    )


@pytest.mark.asyncio
async def test_engine_assembles_services_and_delegates_chat(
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
    monkeypatch.setattr(
        engine_module,
        "should_extract",
        lambda all_msgs, interaction=None: (
            captured.update(
                {
                    "should_extract_all_messages": all_msgs,
                    "should_extract_interaction_messages": interaction,
                }
            )
            or bool(all_msgs)
        ),
    )
    monkeypatch.setattr(engine_module, "detect_skill_from_messages", lambda messages: "skill/demo")
    monkeypatch.setattr(
        engine_module,
        "maybe_generate_session_title",
        lambda llm, profile, first_user_input, first_assistant_output, trace_context=None: (
            captured.update({"title_trace_context": trace_context})
            or asyncio.sleep(0, result="生成标题")
        ),
    )
    monkeypatch.setattr(
        engine_module,
        "extract_memories",
        lambda profile, messages, llm_client=None, trace_context=None: (
            captured.update(
                {
                    "extract_profile": profile,
                    "extract_messages": messages,
                    "extract_llm_client": llm_client,
                    "extract_trace_context": trace_context,
                }
            )
            or asyncio.sleep(
                0,
                result=[{"type": "feedback", "content": "记住这个偏好"}],
            )
        ),
    )

    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model", enable_memory=True),
        llm_client=_StubLLM(),
    )
    session_id = engine.create_session("")

    await engine.chat(session_id, "hello")

    pending_title = engine.take_pending_session_title(session_id)
    pending_memory = engine.take_pending_memory_extraction(session_id)

    assert pending_title == {
        "first_user_input": "hello",
        "first_assistant_output": "assistant-output",
        "trace_context": pending_title["trace_context"],
    }
    assert pending_title["trace_context"]["X-Trace-Session-Id"] == session_id
    assert pending_title["trace_context"]["X-Trace-Chat-Run-Id"]
    assert pending_title["trace_context"]["X-Trace-Loop-Name"] == "root"
    assert captured["should_extract_all_messages"] == pending_memory["messages"]
    assert captured["should_extract_interaction_messages"] == [
        {"role": "user", "content": "hello"},
        {"role": "assistant", "content": "assistant-output"},
    ]
    assert pending_memory == {
        "messages": [
            {"role": "user", "content": "hello"},
            {"role": "assistant", "content": "assistant-output"},
        ],
        "user_id": None,
        "skill_name": "skill/demo",
        "trace_context": pending_memory["trace_context"],
    }
    assert pending_memory["trace_context"] == pending_title["trace_context"]

    await engine.finalize_pending_session_title(session_id, pending_title)
    await engine.finalize_pending_memory_extraction(session_id, pending_memory)

    assert engine.get_session(session_id).intent == "生成标题"
    assert captured["title_trace_context"] == pending_title["trace_context"]
    assert captured["extract_profile"] is engine._profile
    assert captured["extract_messages"] == pending_memory["messages"]
    assert captured["extract_llm_client"] is engine._llm
    assert captured["extract_trace_context"] == pending_memory["trace_context"]
    assert engine._memory_store is not None
    memories = engine._memory_store.list_recent(skill_name="skill/demo")
    assert len(memories) == 1
    assert memories[0]["type"] == "feedback"
    assert memories[0]["content"] == "记住这个偏好"
    assert memories[0]["source_session"] == session_id
    assert memories[0]["skill_name"] == "skill/demo"


def test_engine_registers_tool_providers_by_capability(tmp_path: Path) -> None:
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        execution_runtime=_FileOnlyRuntime(),
    )

    assert engine.tool_registry.provider_names() == ["builtin", "file_ops", "fork"]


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
    session_dir = engine.session_manager.session_dir(session_id)
    session_dir.mkdir(parents=True, exist_ok=True)
    (session_dir / "PLAN.yaml").write_text(
        "title: demo\nobjective: ship it\nsteps:\n  - label: first step\n",
        encoding="utf-8",
    )

    result = await engine.exit_planning_mode(session_id)
    entries = engine.session_manager.history_store(session_id).entries()

    assert result["task_count"] == 1
    assert any(entry.get("kind") == "plan_status" for entry in entries)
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
    monkeypatch.setattr(engine, "take_pending_memory_extraction", lambda session_id_arg: None)

    async def _noop_finalize(session_id_arg: str, pending: Any) -> None:
        del session_id_arg, pending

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
    builtin_skill_dir = builtin_dir / "builtin____demo"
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
    session_skills_dir = engine.session_manager.session_dir(session_id) / ".agent" / "skills"

    assert (session_skills_dir / "builtin____demo" / "SKILL.md").is_file()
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
        "builtin____skill-registry",
        "Skill Registry 探索指南",
        "内置技能",
    )
    _write_skill_doc(
        local_dir,
        "builtin____skill-registry",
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
        engine.session_manager.session_dir(session_id)
        / ".agent"
        / "skills"
        / "builtin____skill-registry"
        / "SKILL.md"
    )
    local_skill_path = local_dir / "builtin____skill-registry" / "SKILL.md"

    assert engine.get_skill_stats(session_id) == {
        "loaded_skill_count": 1,
        "loaded_skill_names": ["builtin/skill-registry"],
        "remote_connected": False,
        "remote_skill_count": 0,
    }
    assert engine.list_session_skills(session_id) == [
        {
            "skill_id": "builtin/skill-registry",
            "dir_name": "builtin____skill-registry",
            "description": "内置技能",
            "path": str(session_skill_path),
            "references": [],
            "local": True,
        }
    ]
    assert engine.list_skills() == [
        {
            "skill_id": "builtin/skill-registry",
            "dir_name": "builtin____skill-registry",
            "description": "内置技能",
            "path": str(local_skill_path),
            "references": [],
            "local": True,
        }
    ]
    assert engine.search_skills("builtin/skill-registry") == [
        {
            "skill_id": "builtin/skill-registry",
            "dir_name": "builtin____skill-registry",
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
async def test_engine_chat_resyncs_builtin_skills_for_existing_session(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    builtin_dir = tmp_path / "builtin_skills"
    builtin_skill_dir = builtin_dir / "builtin____demo"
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
        engine.session_manager.session_dir(session_id)
        / ".agent"
        / "skills"
        / "builtin____demo"
        / "SKILL.md"
    )
    assert "初版技能" in session_skill_file.read_text(encoding="utf-8")

    builtin_skill_file.write_text(
        "---\nname: demo\ndescription: 新版技能\n---\nbody\n",
        encoding="utf-8",
    )
    shutil.rmtree(session_skill_file.parent)

    await engine.chat(session_id, "hello")

    assert "新版技能" in session_skill_file.read_text(encoding="utf-8")
    assert orchestrator.calls[0][0].session_id == session_id
