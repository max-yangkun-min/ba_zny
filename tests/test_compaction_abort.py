from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.core.events import Event
from blade_agent.core.runtime.types import AgentLoopResult
from blade_agent.host.orchestrator import (
    ChatOrchestrator,
    ChatRequest,
    PromptBuildResult,
    PromptBuilder,
)
from blade_agent.host.prompting.types import AssembledPrompt, AssemblyTrace
from blade_agent.host.sessions import (
    ContextBuilder,
    JsonlHistoryStore,
    ModeId,
    ModeSpec,
    SessionConfig,
    SessionStatus,
    TemplateId,
)
from blade_agent.host.sessions.compaction import CompactionConfig, Compactor
from blade_agent.host.sessions.compaction.archive import Archiver
from blade_agent.host.sessions.compaction.summarizer import Summarizer
from blade_agent.host.sessions.modes import ToolFilter


def _history_entries() -> list[dict[str, Any]]:
    return [
        {"kind": "message", "message": {"role": "user", "content": "A" * 18_000}},
        {"kind": "message", "message": {"role": "assistant", "content": "B" * 18_000}},
        {"kind": "message", "message": {"role": "tool", "name": "Read", "content": "x" * 5000}},
        {
            "kind": "message",
            "message": {
                "role": "assistant",
                "content": "已有 _usage",
                "_usage": {"prompt_tokens": 52_000},
            },
        },
        {"kind": "message", "message": {"role": "user", "content": "C" * 18_000}},
        {"kind": "message", "message": {"role": "assistant", "content": "D" * 18_000}},
    ]


def _append_history(store: JsonlHistoryStore, entries: list[dict[str, Any]]) -> None:
    branch_tip: str | None = None
    for entry in entries:
        branch_tip = store.append(entry, branch_tip=branch_tip)


class _CancelDuringWriteArchiver(Archiver):
    def write(self, plan, messages, compaction_id):  # type: ignore[override]
        txn = super().write(plan, messages, compaction_id)
        self.rollback(txn)
        raise asyncio.CancelledError


class _FailCommitArchiver(Archiver):
    def commit(self, txn):  # type: ignore[override]
        raise RuntimeError("archive commit failed")


class _SummaryLLM:
    async def complete(self, messages, *, config=None, **kwargs):  # type: ignore[no-untyped-def]
        del messages, config, kwargs
        return {"content": "摘要"}


class _CancelAwareLLM:
    default_model = "cancel-aware"

    def __init__(self, cancel_event: asyncio.Event) -> None:
        self.cancel_event = cancel_event
        self.started = asyncio.Event()

    async def complete(self, messages, *, config=None, **kwargs):  # type: ignore[no-untyped-def]
        del messages, config, kwargs
        self.started.set()
        await self.cancel_event.wait()
        raise asyncio.CancelledError


class _CollectingEventHandler:
    def __init__(self) -> None:
        self.events: list[Event] = []

    def on_event(self, event: Event) -> None:
        self.events.append(event)


@dataclass
class _SessionInfo:
    id: str
    initiator: str = "ui"
    intent: str = ""
    status: SessionStatus = SessionStatus.CREATED
    created_at: datetime = datetime.now(timezone.utc)
    updated_at: datetime = datetime.now(timezone.utc)
    plan_summary: str | None = None
    user_id: str | None = None
    template_id: str = TemplateId.SHIP_ATTACK.value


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
        effective_tip = branch_tip if branch_tip is not None else self._active_branch
        self.append_calls.append((dict(entry), effective_tip))
        entry_id = f"entry-{self._next_id}"
        self._next_id += 1
        prior_entries = [
            dict(item)
            for item in self._entries_by_tip.get(
                effective_tip,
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

    def build_llm_context(self, *, branch_tip: str | None = None) -> list[dict[str, Any]]:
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
        self.status_updates: list[SessionStatus] = []

    def get(self, session_id: str) -> _SessionInfo | None:
        return self._session_info if session_id == "session-1" else None

    def update_status(self, session_id: str, status: SessionStatus, *, plan_summary: str | None = None, workspace_snapshot: tuple[str | None, str | None] | None = None) -> None:
        del plan_summary
        assert session_id == "session-1"
        self.status_updates.append(status)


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

    def sandbox_workspace_for_session(self, session_id: str) -> Path:
        return self.session_dir(session_id)

    def read_session_setup_snapshot(self, session_id: str) -> dict[str, Any] | None:
        return None

    def get_session_config(self, session_id: str) -> SessionConfig:
        assert session_id == "session-1"
        return SessionConfig(model="session-model", enable_thinking=True)

    def read_mcp_sources(self, session_id: str, *, include_credentials: bool = False) -> list[dict[str, Any]]:
        assert session_id == "session-1"
        return []

    def skip_confirmations(self, session_id: str) -> bool:
        assert session_id == "session-1"
        return False

    def read_chat_runtime(self, session_id: str, request_id: str) -> tuple[list[dict[str, Any]], bool, str | None]:
        assert session_id == "session-1"
        return [], False, None

    def consume_channel_context(self, session_id: str, request_id: str) -> str | None:
        assert session_id == "session-1"
        return None


class _ToolRegistry:
    call_tool = object()

    def to_llm_schema(self, *, include_providers=None) -> list[dict[str, Any]]:
        return []

    def list_tools(self, *, include_providers=None) -> list[Any]:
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
    ) -> "_ToolRegistry":
        del include_providers, exclude_tools
        return self


class _PromptBuilder:
    """Real snapshot, stubbed system prompt.

    ``build_prompt`` no longer carries dynamic Context, but the orchestrator
    still needs a genuine ``AssembleContext`` to open the run step.
    """

    def __init__(self) -> None:
        self._delegate = PromptBuilder()
        self._system = AssembledPrompt(
            system_prompt="system-prompt",
            contexts=(),
            trace=AssemblyTrace(system_sections=(), contexts=()),
        )

    def build_prompt(self, **kwargs: Any) -> PromptBuildResult:
        snapshot = self._delegate.build_prompt(**kwargs)
        return PromptBuildResult(
            system_prompt=self._system.system_prompt,
            assembly=self._system,
            assemble_context=snapshot.assemble_context,
        )


class _StubLLM:
    default_model = "default-model"


class _ExitCancelCompactor:
    enabled = True

    def __init__(self) -> None:
        self.should_run_results = [False, True]
        self.started = asyncio.Event()
        self.run_calls: list[dict[str, Any]] = []

    def should_run(
        self,
        messages: list[dict[str, Any]],
        *,
        history_entries: list[dict[str, Any]] | None = None,
    ) -> bool:
        del messages, history_entries
        return self.should_run_results.pop(0)

    async def run(
        self,
        *,
        session_id: str,
        branch_tip: str | None,
        cancel_event: asyncio.Event,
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
        self.started.set()
        await asyncio.sleep(60)


def _build_real_compactor(
    tmp_path: Path,
    *,
    llm: Any,
    archiver: Archiver | None = None,
) -> tuple[Compactor, JsonlHistoryStore, Path, _CollectingEventHandler]:
    session_dir = tmp_path / "session"
    store = JsonlHistoryStore(session_dir)
    _append_history(store, _history_entries())
    handler = _CollectingEventHandler()
    compactor = Compactor(
        history_store=store,
        context_builder=ContextBuilder(store),
        archiver=archiver or Archiver(session_dir),
        summarizer=Summarizer(llm),
        config=CompactionConfig(ratio=0.75, context_window=80_000),
        event_handler=handler,
    )
    return compactor, store, session_dir, handler


@pytest.mark.asyncio
async def test_write_stage_cancel_rolls_back_temp_dir_and_preserves_history(tmp_path: Path) -> None:
    compactor, store, session_dir, _handler = _build_real_compactor(
        tmp_path,
        llm=_CancelAwareLLM(asyncio.Event()),
        archiver=_CancelDuringWriteArchiver(tmp_path / "session"),
    )
    before_entries = store.entries(branch_tip=store.active_branch)

    with pytest.raises(asyncio.CancelledError):
        await compactor.run(
            session_id="session-1",
            branch_tip=store.active_branch,
            cancel_event=asyncio.Event(),
            trigger="manual",
        )

    assert store.entries(branch_tip=store.active_branch) == before_entries
    assert not list((session_dir / "archive").glob(".tmp-*"))
    assert not list((session_dir / "archive").glob("*/*.json"))


@pytest.mark.asyncio
async def test_commit_failure_never_writes_selectable_success_branch(tmp_path: Path) -> None:
    compactor, store, _session_dir, handler = _build_real_compactor(
        tmp_path,
        llm=_SummaryLLM(),
        archiver=_FailCommitArchiver(tmp_path / "session"),
    )
    before_branches = store.branches
    before_entries = store.entries(materialize_external=False)

    with pytest.raises(RuntimeError, match="archive commit failed"):
        await compactor.run(
            session_id="session-1",
            branch_tip=store.active_branch,
            cancel_event=asyncio.Event(),
            trigger="manual",
        )

    assert store.branches == before_branches
    assert store.entries(materialize_external=False) == before_entries
    assert [event.type for event in handler.events if event.type == "compaction:error"] == [
        "compaction:error"
    ]


def test_inline_archive_commit_failure_does_not_write_success_branch(tmp_path: Path) -> None:
    compactor, store, _session_dir, _handler = _build_real_compactor(
        tmp_path,
        llm=_SummaryLLM(),
        archiver=_FailCommitArchiver(tmp_path / "session"),
    )
    before_branches = store.branches
    txn = compactor._archiver.write([], [], "cmp-inline")

    with pytest.raises(RuntimeError, match="archive commit failed"):
        compactor._commit_inline_archive_result(
            session_id="session-1",
            branch_tip=store.active_branch,
            compaction_id="cmp-inline",
            inline_result=SimpleNamespace(
                txn=txn, archived_files=[], archived_tool_calls=[]
            ),
            tokens_before=100,
            tokens_after=50,
            trigger="manual",
        )

    assert store.branches == before_branches
    assert all(entry.get("data", {}).get("compaction_id") != "cmp-inline" for entry in store.entries())


@pytest.mark.asyncio
async def test_summarize_stage_cancel_rolls_back_and_emits_abort(tmp_path: Path) -> None:
    cancel_event = asyncio.Event()
    llm = _CancelAwareLLM(cancel_event)
    compactor, store, session_dir, handler = _build_real_compactor(tmp_path, llm=llm)

    task = asyncio.create_task(
        compactor.run(
            session_id="session-1",
            branch_tip=store.active_branch,
            cancel_event=cancel_event,
            trigger="manual",
        )
    )
    await llm.started.wait()
    cancel_event.set()

    with pytest.raises(asyncio.CancelledError):
        await task

    assert not list((session_dir / "archive").glob(".tmp-*"))
    assert store.entries(branch_tip=store.active_branch)[-1]["kind"] != "compaction"
    assert [event.type for event in handler.events][-1] == "compaction:abort"


@pytest.mark.asyncio
async def test_exit_auto_compaction_cancel_keeps_chat_result_and_skips_compaction(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        kwargs["on_entry"]({"role": "assistant", "content": "assistant-output"})
        return AgentLoopResult(output="ok", turns_used=1)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    compactor = _ExitCancelCompactor()
    session_manager = _RecordingSessionManager(
        tmp_path,
        contexts_by_tip={
            "branch-root": [{"role": "assistant", "content": "before"}],
            "entry-2": [
                {"role": "assistant", "content": "before"},
                {"role": "user", "content": "hello"},
                {"role": "assistant", "content": "assistant-output"},
            ],
        },
    )
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=_ToolRegistry(),
        prompt_builder=_PromptBuilder(),
        compactor_factory=lambda session_id, **_kwargs: compactor,
    )

    # Exit auto compaction is now fire-and-forget (detached asyncio.Task),
    # so the chat task completes before compaction starts.
    result = await orchestrator.chat(
        ChatRequest(session_id="session-1", message="hello", branch_tip="branch-root")
    )
    # Chat completes normally; compaction runs in the background
    assert result.status == "completed"
    # Wait for the detached compaction task to start
    await compactor.started.wait()
    # The main chat task is already done, so stop() has nothing to cancel
    assert orchestrator.stop("session-1") is False


@pytest.mark.asyncio
async def test_cancel_pending_compaction_settles_manual_run(tmp_path: Path) -> None:
    from blade_agent.host.orchestrator.chat_compaction import CompactionTaskState

    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=_RecordingSessionManager(tmp_path, contexts_by_tip={}),
        tool_registry=_ToolRegistry(),
        prompt_builder=_PromptBuilder(),
        compactor_factory=lambda session_id, **_kwargs: _ExitCancelCompactor(),
    )
    started = asyncio.Event()

    async def _long() -> None:
        started.set()
        await asyncio.sleep(30)

    task = asyncio.create_task(_long())
    orchestrator._compaction_tasks["s"] = CompactionTaskState(
        task=task, cancel_event=asyncio.Event()
    )
    await started.wait()

    # A linear rewind calls this; it must settle the manual /compact task too.
    await orchestrator.cancel_pending_compaction("s")
    assert task.done()


@pytest.mark.asyncio
async def test_exit_auto_compaction_skips_when_chat_is_paused(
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

    compactor = _ExitCancelCompactor()
    session_manager = _RecordingSessionManager(
        tmp_path,
        contexts_by_tip={
            "branch-root": [{"role": "assistant", "content": "before"}],
            "entry-2": [
                {"role": "assistant", "content": "before"},
                {"role": "user", "content": "hello"},
                {"role": "assistant", "content": "assistant-output"},
            ],
        },
    )
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=_ToolRegistry(),
        prompt_builder=_PromptBuilder(),
        compactor_factory=lambda session_id, **_kwargs: compactor,
    )

    result = await orchestrator.chat(
        ChatRequest(session_id="session-1", message="hello", branch_tip="branch-root")
    )

    assert result.status == "paused"
    assert compactor.run_calls == []
    assert compactor.should_run_results == [True]


@pytest.mark.asyncio
async def test_exit_auto_compaction_skips_failed_empty_response(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        kwargs["on_entry"]({"role": "assistant", "content": ""})
        return AgentLoopResult(output="", turns_used=1)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    compactor = _ExitCancelCompactor()
    session_manager = _RecordingSessionManager(
        tmp_path,
        contexts_by_tip={
            "branch-root": [{"role": "assistant", "content": "before"}],
            "entry-2": [
                {"role": "assistant", "content": "before"},
                {"role": "user", "content": "hello"},
                {"role": "assistant", "content": ""},
            ],
        },
    )
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=_ToolRegistry(),
        prompt_builder=_PromptBuilder(),
        compactor_factory=lambda session_id, **_kwargs: compactor,
    )

    result = await orchestrator.chat(
        ChatRequest(session_id="session-1", message="hello", branch_tip="branch-root")
    )

    assert result.status == "failed"
    assert compactor.run_calls == []
    assert compactor.should_run_results == [True]


@pytest.mark.asyncio
async def test_cancel_does_not_increment_failure_counter(tmp_path: Path) -> None:
    cancel_event = asyncio.Event()
    llm = _CancelAwareLLM(cancel_event)
    compactor, store, session_dir, _handler = _build_real_compactor(tmp_path, llm=llm)
    state_path = session_dir / "compaction_state.json"
    state_path.write_text(
        json.dumps({"consecutive_failures": 2, "last_failure_at": "2026-04-18T00:00:00+00:00"}),
        encoding="utf-8",
    )

    task = asyncio.create_task(
        compactor.run(
            session_id="session-1",
            branch_tip=store.active_branch,
            cancel_event=cancel_event,
            trigger="manual",
        )
    )
    await llm.started.wait()
    cancel_event.set()

    with pytest.raises(asyncio.CancelledError):
        await task

    state = json.loads(state_path.read_text(encoding="utf-8"))
    assert state["consecutive_failures"] == 2
