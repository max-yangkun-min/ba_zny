from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.core.hooks import LlmRequestHookInput, HookContext
from blade_agent.core.runtime.types import AgentLoopResult
from blade_agent.host.llm import EngineConfig
from blade_agent.host.orchestrator import (
    ChatOrchestrator,
    ChatRequest,
    PromptBuildResult,
    PromptBuilder,
)
from blade_agent.host.prompting.types import AssembledPrompt, AssemblyTrace
from blade_agent.host.sessions import (
    ModeId,
    ModeSpec,
    SessionConfig,
    SessionStatus,
    TemplateId,
)
from blade_agent.host.sessions.compaction.archive import Archiver
from blade_agent.host.sessions.compaction.compactor import Compactor
from blade_agent.host.sessions.compaction.types import CompactionConfig
from blade_agent.host.sessions.context import ContextBuilder
from blade_agent.host.sessions.modes import ToolFilter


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
        stored_entry = dict(entry)
        stored_entry.setdefault("id", entry_id)
        prior_entries.append(stored_entry)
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
        workspace_snapshot: tuple[str | None, str | None] | None = None,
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
    ) -> _ToolRegistry:
        del include_providers, exclude_tools
        return self


class _ReadBurstToolRegistry:
    def __init__(self, *, payload_size: int = 25_000) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self._payload_size = payload_size

    def to_llm_schema(self, *, include_providers=None) -> list[dict[str, Any]]:
        return [
            {
                "type": "function",
                "function": {
                    "name": "Read",
                    "description": "读取文件",
                    "parameters": {
                        "type": "object",
                        "properties": {"file_path": {"type": "string"}},
                        "required": ["file_path"],
                    },
                },
            }
        ]

    def list_tools(self, *, include_providers=None) -> list[Any]:
        return []

    def list_runtime_names(self) -> list[str]:
        return ["Read"]

    def resolve_from_llm(self, name: str) -> str | None:
        return "Read" if name == "Read" else None

    def subset(
        self,
        *,
        include_providers: set[str] | None = None,
        exclude_tools: set[str] | None = None,
    ) -> _ReadBurstToolRegistry:
        del include_providers, exclude_tools
        return self

    async def call_tool(self, tool_name: str, arguments: dict[str, Any], **_: Any) -> Any:
        self.calls.append((tool_name, dict(arguments)))
        file_path = str(arguments.get("file_path") or "unknown")
        return SimpleNamespace(
            output=f"{file_path}\n" + ("展开后的超大工具结果" * self._payload_size),
            is_error=False,
            metadata=None,
            extra_content=None,
            pause=None,
        )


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


class _TwoTurnBurstLLM:
    default_model = "default-model"

    def __init__(self, tool_count: int = 6) -> None:
        self._tool_count = tool_count
        self.complete_calls: list[list[dict[str, Any]]] = []
        self.prepare_calls: list[list[dict[str, Any]]] = []

    def prepare_history(
        self,
        messages: list[dict[str, Any]],
        *,
        config: Any = None,
    ) -> list[dict[str, Any]]:
        del config
        self.prepare_calls.append([dict(item) for item in messages])
        return [dict(item) for item in messages]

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
        del tools, config, on_delta, on_reasoning_delta
        self.complete_calls.append([dict(item) for item in messages])
        if len(self.complete_calls) == 1:
            tool_calls = [
                {
                    "id": f"read-{index}",
                    "type": "function",
                    "function": {
                        "name": "Read",
                        "arguments": f'{{"file_path":"paper-{index}.pdf"}}',
                    },
                }
                for index in range(self._tool_count)
            ]
            if on_tool_call_created is not None:
                for tool_call in tool_calls:
                    on_tool_call_created(tool_call)
            return {"role": "assistant", "content": "", "tool_calls": tool_calls}
        return {"role": "assistant", "content": "已完成综述"}


class _UnusedSummarizer:
    async def summarize(self, *_args: Any, **_kwargs: Any) -> str:
        raise AssertionError("inline tool-result archive should not call summarizer")


class _FakeCompactor:
    def __init__(
        self,
        *,
        should_run_results: list[bool] | None = None,
        run_results: list[Any] | None = None,
    ) -> None:
        self.should_run_results = list(should_run_results or [])
        self.run_results = list(run_results or [])
        self.should_run_calls: list[dict[str, Any]] = []
        self.run_calls: list[dict[str, Any]] = []

    def should_run(
        self,
        messages: list[dict[str, Any]],
        *,
        history_entries: list[dict[str, Any]] | None = None,
    ) -> bool:
        self.should_run_calls.append(
            {"messages": [dict(item) for item in messages], "history_entries": history_entries}
        )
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
    entries_by_tip: dict[str | None, list[dict[str, Any]]] | None = None,
    compactor: _FakeCompactor | None = None,
) -> tuple[ChatOrchestrator, _RecordingSessionManager]:
    session_manager = _RecordingSessionManager(
        tmp_path,
        contexts_by_tip=contexts_by_tip,
        entries_by_tip=entries_by_tip,
    )
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=_ToolRegistry(),
        prompt_builder=_PromptBuilder(),
        compactor_factory=(
            lambda session_id, **_kwargs: compactor
        ) if compactor is not None else None,
    )
    return orchestrator, session_manager


@pytest.mark.asyncio
async def test_chat_orchestrator_archives_large_tool_burst_before_second_llm_request(
    tmp_path: Path,
) -> None:
    session_manager = _RecordingSessionManager(
        tmp_path,
        contexts_by_tip={None: []},
    )
    history_store = session_manager.history_store("session-1")
    real_context_builder = ContextBuilder(history_store)
    session_manager._context_builder = real_context_builder
    llm = _TwoTurnBurstLLM(tool_count=6)
    tool_registry = _ReadBurstToolRegistry(payload_size=8_000)
    compactor = Compactor(
        history_store=history_store,
        context_builder=real_context_builder,
        archiver=Archiver(session_manager.session_dir("session-1")),
        summarizer=_UnusedSummarizer(),
        config=CompactionConfig(ratio=0.2, context_window=20_000),
    )
    orchestrator = ChatOrchestrator(
        llm=llm,
        session_manager=session_manager,
        tool_registry=tool_registry,
        prompt_builder=_PromptBuilder(),
        compactor_factory=lambda _session_id, **_kwargs: compactor,
    )

    result = await orchestrator.chat(
        ChatRequest(
            session_id="session-1",
            message="一次性读取所有文件，然后写总摘要",
        )
    )

    assert result.status == "completed"
    assert len(llm.complete_calls) == 2
    second_request = llm.complete_calls[1]
    tool_messages = [message for message in second_request if message.get("role") == "tool"]
    assert len(tool_messages) == 6
    assert all("[已归档工具结果]" in str(message.get("content")) for message in tool_messages)
    assert all(len(str(message.get("content"))) < 1_200 for message in tool_messages)
    assert any(
        entry.get("kind") == "tool_result_archive"
        for entry in history_store.entries(branch_tip=history_store.active_branch)
    )


@pytest.mark.asyncio
async def test_chat_orchestrator_compacts_existing_history_before_current_turn(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    captured: dict[str, Any] = {}

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured["history"] = kwargs["history"]
        return AgentLoopResult(output="ok", turns_used=2)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    compactor = _FakeCompactor(
        should_run_results=[True],
        run_results=[SimpleNamespace(new_branch_tip="cmp-mid", compaction_id="cmp-1")],
    )
    orchestrator, _ = _build_orchestrator(
        tmp_path,
        contexts_by_tip={
            "branch-root": [{"role": "assistant", "content": "before"}],
            "cmp-mid": [{"role": "user", "content": "<compaction-summary>summary</compaction-summary>"}],
        },
        entries_by_tip={
            "branch-root": [
                {"kind": "message", "message": {"role": "assistant", "content": "before"}},
            ],
            "cmp-mid": [
                {
                    "kind": "compaction",
                    "message": {
                        "role": "user",
                        "content": "<compaction-summary>summary</compaction-summary>",
                    },
                }
            ]
        },
        compactor=compactor,
    )

    await orchestrator.chat(
        ChatRequest(session_id="session-1", message="hello", branch_tip="branch-root")
    )

    assert compactor.should_run_calls[0]["messages"] == [
        {"role": "assistant", "content": "before"},
    ]
    assert compactor.run_calls == [
        {
            "session_id": "session-1",
            "branch_tip": "branch-root",
            "cancel_event": compactor.run_calls[0]["cancel_event"],
            "trigger": "auto",
        }
    ]
    assert captured["history"] == [
        {"role": "user", "content": "<compaction-summary>summary</compaction-summary>"},
        {"role": "user", "content": "hello", "_entry_id": "entry-1"},
    ]


@pytest.mark.asyncio
async def test_chat_orchestrator_does_not_run_compaction_when_disabled(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.setenv("COMPACTION_RATIO", "0")
    assert EngineConfig().compaction_ratio == 0

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        kwargs["on_entry"]({"role": "assistant", "content": "assistant-output"})
        return AgentLoopResult(output="ok", turns_used=1)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    compactor = _FakeCompactor(should_run_results=[False, False])
    orchestrator, _ = _build_orchestrator(
        tmp_path,
        contexts_by_tip={"branch-root": [{"role": "assistant", "content": "before"}]},
        compactor=compactor,
    )

    await orchestrator.chat(
        ChatRequest(session_id="session-1", message="hello", branch_tip="branch-root")
    )

    assert compactor.run_calls == []


@pytest.mark.asyncio
async def test_chat_orchestrator_skips_compaction_when_planning_is_active(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        kwargs["on_entry"]({"role": "assistant", "content": "assistant-output"})
        await kwargs["hook_runner"].run_llm_request_hooks(
            LlmRequestHookInput(
                messages=[
                    {"role": "system", "content": "system-prompt"},
                    {"role": "user", "content": "hello"},
                ],
                turn_index=1,
                context=HookContext(history=[], session_id="session-1", cwd=str(tmp_path)),
            )
        )
        return AgentLoopResult(output="ok", turns_used=1)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    compactor = _FakeCompactor(should_run_results=[False, False])
    orchestrator, _ = _build_orchestrator(
        tmp_path,
        contexts_by_tip={"branch-root": [{"role": "assistant", "content": "before"}]},
        entries_by_tip={"branch-root": [{"kind": "planning_enter"}]},
        compactor=compactor,
    )

    await orchestrator.chat(
        ChatRequest(session_id="session-1", message="hello", branch_tip="branch-root")
    )

    assert compactor.should_run_calls[0]["history_entries"][0] == {"kind": "planning_enter"}
    assert compactor.run_calls == []
