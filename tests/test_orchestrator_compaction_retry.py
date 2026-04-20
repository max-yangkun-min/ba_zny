from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.core.runtime.types import AgentLoopResult
from blade_agent.host.llm import ContextLengthExceeded
from blade_agent.host.orchestrator import ChatOrchestrator, ChatRequest, PromptBuildResult
from blade_agent.host.sessions import ModeId, ModeSpec, SessionConfig, SessionStatus, TemplateId
from blade_agent.host.sessions.modes import ToolFilter


@dataclass
class _SessionInfo:
    id: str
    intent: str = ""
    status: SessionStatus = SessionStatus.CREATED
    created_at: datetime = datetime.now(timezone.utc)
    updated_at: datetime = datetime.now(timezone.utc)
    plan_summary: str | None = None
    user_id: str | None = None
    template_id: str = TemplateId.DEFAULT.value


class _RecordingHistoryStore:
    def __init__(
        self,
        *,
        entries_by_tip: dict[str | None, list[dict[str, Any]]] | None = None,
    ) -> None:
        self._entries_by_tip = {
            key: [dict(item) for item in value]
            for key, value in (entries_by_tip or {}).items()
        }
        self.append_calls: list[tuple[dict[str, Any], str | None]] = []
        self._next_id = 1
        self._active_branch: str | None = None

    def append(self, entry: dict[str, Any], *, branch_tip: str | None = None) -> str:
        effective_branch_tip = branch_tip if branch_tip is not None else self._active_branch
        self.append_calls.append((dict(entry), effective_branch_tip))
        entry_id = f"entry-{self._next_id}"
        self._next_id += 1
        prior_entries = [
            dict(item)
            for item in self._entries_by_tip.get(
                effective_branch_tip,
                self._entries_by_tip.get(None, []),
            )
        ]
        prior_entries.append(dict(entry))
        self._entries_by_tip[entry_id] = prior_entries
        self._active_branch = entry_id
        return entry_id

    def entries(self, *, branch_tip: str | None = None) -> list[dict[str, Any]]:
        resolved_tip = branch_tip if branch_tip is not None else self._active_branch
        return [
            dict(item)
            for item in self._entries_by_tip.get(
                resolved_tip,
                self._entries_by_tip.get(None, []),
            )
        ]

    @property
    def active_branch(self) -> str | None:
        return self._active_branch


class _RecordingContextBuilder:
    def __init__(self, contexts_by_tip: dict[str | None, list[dict[str, Any]]]) -> None:
        self._contexts_by_tip = {
            key: [dict(item) for item in value]
            for key, value in contexts_by_tip.items()
        }
        self.calls: list[str | None] = []

    def build_llm_context(self, *, branch_tip: str | None = None) -> list[dict[str, Any]]:
        self.calls.append(branch_tip)
        return [
            dict(item)
            for item in self._contexts_by_tip.get(
                branch_tip,
                self._contexts_by_tip.get(None, []),
            )
        ]


class _RecordingIndex:
    def __init__(self) -> None:
        self._session_info = _SessionInfo(id="session-1")
        self.status_updates: list[tuple[str, SessionStatus]] = []

    def get(self, session_id: str) -> _SessionInfo | None:
        return self._session_info if session_id == "session-1" else None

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
    def __init__(self) -> None:
        self.spec = ModeSpec(
            id=ModeId.EXECUTING,
            title="执行模式",
            prompt="",
            tool_filter=ToolFilter(),
            pause_on_tools=frozenset(),
            max_turns=5,
        )

    def get_mode(self, history_store: Any, branch_tip: str | None = None) -> ModeId:
        del history_store, branch_tip
        return ModeId.EXECUTING

    def get_spec(self, mode: ModeId | str) -> ModeSpec:
        assert ModeId(str(mode)) == ModeId.EXECUTING
        return self.spec


class _RecordingSessionManager:
    def __init__(
        self,
        tmp_path: Path,
        *,
        contexts_by_tip: dict[str | None, list[dict[str, Any]]],
        entries_by_tip: dict[str | None, list[dict[str, Any]]] | None = None,
    ) -> None:
        self.index = _RecordingIndex()
        self.mode_manager = _RecordingModeManager()
        self._history_store = _RecordingHistoryStore(entries_by_tip=entries_by_tip)
        self._context_builder = _RecordingContextBuilder(contexts_by_tip)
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

    def user_workspace(self, session_id: str) -> Path:
        return self.session_dir(session_id)

    def get_session_config(self, session_id: str) -> SessionConfig:
        assert session_id == "session-1"
        return SessionConfig(model="session-model", enable_thinking=True)


class _ToolRegistry:
    call_tool = object()

    def to_llm_schema(self) -> list[dict[str, Any]]:
        return []

    def list_tools(self) -> list[Any]:
        return []

    def list_runtime_names(self) -> list[str]:
        return []

    def resolve_from_llm(self, name: str) -> str | None:
        del name
        return None

    def subset(
        self,
        *,
        include_providers: set[str] | None = None,
        exclude_tools: set[str] | None = None,
    ) -> _ToolRegistry:
        del include_providers, exclude_tools
        return self


class _PromptBuilder:
    def build_prompt(self, **kwargs: Any) -> PromptBuildResult:
        del kwargs
        return PromptBuildResult(system_prompt="system-prompt", user_message_injections=())


class _InjectingPromptBuilder:
    def build_prompt(self, **kwargs: Any) -> PromptBuildResult:
        del kwargs
        return PromptBuildResult(
            system_prompt="system-prompt",
            user_message_injections=("请严格遵守审查要求。",),
        )


class _StubLLM:
    default_model = "default-model"


class _FakeCompactor:
    def __init__(
        self,
        *,
        should_run_results: list[bool] | None = None,
        run_results: list[Any] | None = None,
    ) -> None:
        self.should_run_results = list(should_run_results or [])
        self.run_results = list(run_results or [])
        self.run_calls: list[dict[str, Any]] = []

    def should_run(
        self,
        messages: list[dict[str, Any]],
        *,
        history_entries: list[dict[str, Any]] | None = None,
    ) -> bool:
        del messages, history_entries
        if not self.should_run_results:
            return False
        return self.should_run_results.pop(0)

    async def run(
        self,
        *,
        session_id: str,
        branch_tip: str | None,
        cancel_event: Any,
        trigger: str,
    ) -> Any:
        self.run_calls.append(
            {
                "session_id": session_id,
                "branch_tip": branch_tip,
                "cancel_event": cancel_event,
                "trigger": trigger,
            }
        )
        result = self.run_results.pop(0) if self.run_results else None
        if isinstance(result, BaseException):
            raise result
        return result


def _build_orchestrator(
    tmp_path: Path,
    *,
    contexts_by_tip: dict[str | None, list[dict[str, Any]]],
    compactor: _FakeCompactor,
    prompt_builder: Any | None = None,
) -> ChatOrchestrator:
    session_manager = _RecordingSessionManager(tmp_path, contexts_by_tip=contexts_by_tip)
    return ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=_ToolRegistry(),
        prompt_builder=prompt_builder or _PromptBuilder(),
        compactor_factory=lambda session_id: compactor,
    )


@pytest.mark.asyncio
async def test_chat_orchestrator_retries_after_context_length_exceeded(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    calls: list[list[dict[str, Any]]] = []

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        calls.append(kwargs["history"])
        if len(calls) == 1:
            raise ContextLengthExceeded("too long")
        kwargs["on_entry"]({"role": "assistant", "content": "assistant-output"})
        return AgentLoopResult(output="ok", turns_used=1)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    compactor = _FakeCompactor(
        should_run_results=[False, False],
        run_results=[SimpleNamespace(new_branch_tip="cmp-retry")],
    )
    orchestrator = _build_orchestrator(
        tmp_path,
        contexts_by_tip={
            "branch-root": [{"role": "assistant", "content": "before"}],
            "cmp-retry": [{"role": "user", "content": "<compaction-summary>summary</compaction-summary>"}],
            "entry-2": [{"role": "assistant", "content": "ignored"}],
        },
        compactor=compactor,
    )

    result = await orchestrator.chat(
        ChatRequest(session_id="session-1", message="hello", branch_tip="branch-root")
    )

    assert result.output == "ok"
    assert calls == [
        [
            {"role": "assistant", "content": "before"},
            {"role": "user", "content": "hello"},
        ],
        [
            {"role": "user", "content": "<compaction-summary>summary</compaction-summary>"},
            {"role": "user", "content": "hello"},
        ],
    ]
    assert compactor.run_calls == [
        {
            "session_id": "session-1",
            "branch_tip": "entry-1",
            "cancel_event": compactor.run_calls[0]["cancel_event"],
            "trigger": "forced_retry",
        }
    ]


@pytest.mark.asyncio
async def test_chat_orchestrator_forced_retry_preserves_user_message_injections(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    calls: list[list[dict[str, Any]]] = []

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        calls.append(kwargs["history"])
        if len(calls) == 1:
            raise ContextLengthExceeded("too long")
        kwargs["on_entry"]({"role": "assistant", "content": "assistant-output"})
        return AgentLoopResult(output="ok", turns_used=1)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    compactor = _FakeCompactor(
        should_run_results=[False, False],
        run_results=[SimpleNamespace(new_branch_tip="cmp-retry")],
    )
    orchestrator = _build_orchestrator(
        tmp_path,
        contexts_by_tip={
            "branch-root": [{"role": "assistant", "content": "before"}],
            "cmp-retry": [
                {"role": "user", "content": "<compaction-summary>summary</compaction-summary>"},
                {"role": "user", "content": "hello"},
            ],
            "entry-2": [{"role": "assistant", "content": "ignored"}],
        },
        compactor=compactor,
        prompt_builder=_InjectingPromptBuilder(),
    )

    result = await orchestrator.chat(
        ChatRequest(session_id="session-1", message="hello", branch_tip="branch-root")
    )

    assert result.output == "ok"
    assert calls == [
        [
            {"role": "assistant", "content": "before"},
            {"role": "user", "content": "请严格遵守审查要求。\n\nhello"},
        ],
        [
            {"role": "user", "content": "<compaction-summary>summary</compaction-summary>"},
            {"role": "user", "content": "请严格遵守审查要求。\n\nhello"},
        ],
    ]


@pytest.mark.asyncio
async def test_chat_orchestrator_raises_clear_error_when_retry_still_overflows(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        del kwargs
        raise ContextLengthExceeded("still too long")

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    compactor = _FakeCompactor(
        should_run_results=[False],
        run_results=[SimpleNamespace(new_branch_tip="cmp-retry")],
    )
    orchestrator = _build_orchestrator(
        tmp_path,
        contexts_by_tip={
            "branch-root": [{"role": "assistant", "content": "before"}],
            "cmp-retry": [{"role": "user", "content": "<compaction-summary>summary</compaction-summary>"}],
        },
        compactor=compactor,
    )

    with pytest.raises(RuntimeError, match="上下文整理后仍超出模型限制，请开启新会话"):
        await orchestrator.chat(
            ChatRequest(session_id="session-1", message="hello", branch_tip="branch-root")
        )


@pytest.mark.asyncio
async def test_chat_orchestrator_raises_when_forced_retry_compaction_fails(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        del kwargs
        raise ContextLengthExceeded("too long")

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    compactor = _FakeCompactor(
        should_run_results=[False],
        run_results=[RuntimeError("compact failed")],
    )
    orchestrator = _build_orchestrator(
        tmp_path,
        contexts_by_tip={"branch-root": [{"role": "assistant", "content": "before"}]},
        compactor=compactor,
    )

    with pytest.raises(RuntimeError, match="compact failed"):
        await orchestrator.chat(
            ChatRequest(session_id="session-1", message="hello", branch_tip="branch-root")
        )
