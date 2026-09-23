from __future__ import annotations

import asyncio
import contextlib
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.core.events import Event, emit
from blade_agent.host._checkpoint_helpers import CheckpointHelperMixin
from blade_agent.host.orchestrator import ChatOrchestrator
from blade_agent.host.orchestrator.chat_compaction import (
    ManualCompactionConflictError,
    _record_manual_failure,
)
from blade_agent.host.sessions import SessionStatus, TemplateId
from blade_agent.host.sessions.history import JsonlHistoryStore
from blade_agent.host.sessions.compaction.types import CompactionResult


@dataclass
class _SessionInfo:
    id: str
    intent: str = ""
    status: SessionStatus = SessionStatus.CREATED
    created_at: datetime = datetime.now(timezone.utc)
    updated_at: datetime = datetime.now(timezone.utc)
    plan_summary: str | None = None
    user_id: str | None = None
    template_id: str = TemplateId.SHIP_ATTACK.value


class _HistoryStore:
    def __init__(self) -> None:
        self.active_branch = "branch-root"
        self.appended: list[dict[str, Any]] = []

    def append(self, entry: dict[str, Any], *, branch_tip: str | None = None) -> str:
        self.appended.append(entry)
        return branch_tip or self.active_branch

    def entries(self, *, materialize_external: bool = True) -> list[dict[str, Any]]:
        del materialize_external
        return list(self.appended)


class _SessionManager:
    def __init__(self, tmp_path: Path) -> None:
        self.index = SimpleNamespace(get=lambda session_id: _SessionInfo(id=session_id))
        self._history_store = _HistoryStore()
        self._session_dir = tmp_path / "session-1"
        self._session_dir.mkdir(parents=True, exist_ok=True)

    def history_store(self, session_id: str) -> _HistoryStore:
        assert session_id == "session-1"
        return self._history_store

    def session_dir(self, session_id: str) -> Path:
        assert session_id == "session-1"
        return self._session_dir


class _ToolRegistry:
    def subset(self, **kwargs: Any) -> "_ToolRegistry":
        del kwargs
        return self

    def to_llm_schema(self, *, include_providers=None) -> list[dict[str, Any]]:
        return []

    def list_tools(self, *, include_providers=None) -> list[Any]:
        return []

    def list_runtime_names(self) -> list[str]:
        return []


class _StubLLM:
    default_model = "stub-model"


class _ManualCompactor:
    enabled = True

    def __init__(
        self,
        *,
        result: CompactionResult | None = None,
        gate: asyncio.Event | None = None,
    ) -> None:
        self.result = result or CompactionResult(
            compaction_id="cmp-1",
            new_branch_tip="cmp-tip",
            summary_text="summary",
            archived_files=[],
            tokens_before=100,
            tokens_after=40,
        )
        self.gate = gate
        self.started = asyncio.Event()
        self.run_calls: list[dict[str, Any]] = []

    async def run(
        self,
        *,
        session_id: str,
        branch_tip: str | None,
        cancel_event: asyncio.Event,
        trigger: str,
    ) -> CompactionResult:
        self.run_calls.append(
            {
                "session_id": session_id,
                "branch_tip": branch_tip,
                "cancel_event": cancel_event,
                "trigger": trigger,
            }
        )
        self.started.set()
        if self.gate is not None:
            await self.gate.wait()
        return self.result


class _DisabledCompactor(_ManualCompactor):
    enabled = False

    async def run(self, **kwargs: Any) -> CompactionResult:  # pragma: no cover
        raise AssertionError("disabled compactor should not run")


def _build_orchestrator(
    tmp_path: Path,
    *,
    compactor: Any,
) -> ChatOrchestrator:
    session_manager = _SessionManager(tmp_path)
    return ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=_ToolRegistry(),
        compactor_factory=lambda session_id, **_kwargs: compactor,
    )


@pytest.mark.asyncio
async def test_run_manual_compaction_happy_path_returns_compaction_result(tmp_path: Path) -> None:
    compactor = _ManualCompactor()
    orchestrator = _build_orchestrator(tmp_path, compactor=compactor)

    result = await orchestrator.run_manual_compaction("session-1")

    assert isinstance(result, CompactionResult)
    assert result.compaction_id == "cmp-1"
    assert compactor.run_calls == [
        {
            "session_id": "session-1",
            "branch_tip": "branch-root",
            "cancel_event": compactor.run_calls[0]["cancel_event"],
            "trigger": "manual",
        }
    ]


@pytest.mark.asyncio
async def test_run_manual_compaction_can_trigger_without_waiting(tmp_path: Path) -> None:
    gate = asyncio.Event()
    compactor = _ManualCompactor(gate=gate)
    orchestrator = _build_orchestrator(tmp_path, compactor=compactor)

    result = await orchestrator.run_manual_compaction("session-1", wait=False)

    assert result == {"status": "accepted"}
    await compactor.started.wait()
    assert "session-1" in orchestrator._compaction_tasks
    task = orchestrator._compaction_tasks["session-1"].task
    gate.set()
    await asyncio.gather(task, return_exceptions=True)
    assert orchestrator._compaction_tasks == {}


@pytest.mark.asyncio
@pytest.mark.parametrize("emitted", ["none", "start", "error"])
async def test_manual_compaction_failure_after_ack_emits_one_terminal_event(
    tmp_path: Path, emitted: str
) -> None:
    class FailingCompactor(_ManualCompactor):
        async def run(self, **kwargs: Any) -> CompactionResult:
            if emitted == "start":
                emit(
                    self._event_handler,
                    "compaction:start",
                    session_id=kwargs["session_id"],
                    compaction_id="cmp-1",
                    trigger="manual",
                )
            if emitted == "error":
                emit(
                    self._event_handler,
                    "compaction:error",
                    session_id=kwargs["session_id"],
                    compaction_id="cmp-1",
                    reason="整理失败，请稍后重试",
                    fallback_applied=False,
                )
            raise RuntimeError("internal-secret")

    class Recorder:
        def __init__(self) -> None:
            self.events: list[Event] = []

        def on_event(self, event: Event) -> None:
            self.events.append(event)

    recorder = Recorder()
    orchestrator = _build_orchestrator(tmp_path, compactor=FailingCompactor())

    assert await orchestrator.run_manual_compaction(
        "session-1", event_handler=recorder, wait=False
    ) == {"status": "accepted"}
    task = orchestrator._compaction_tasks["session-1"].task
    assert isinstance((await asyncio.gather(task, return_exceptions=True))[0], RuntimeError)

    terminal = [event for event in recorder.events if event.type == "compaction:error"]
    assert len(terminal) == 1
    assert "internal-secret" not in str(terminal[0].payload)
    history = orchestrator._session_manager.history_store("session-1").appended
    assert len(history) == 1
    assert history[0]["data"]["compaction_id"] == terminal[0].payload["compaction_id"]


@pytest.mark.asyncio
async def test_manual_compaction_cancel_before_start_emits_abort(tmp_path: Path) -> None:
    gate = asyncio.Event()
    compactor = _ManualCompactor(gate=gate)

    class Recorder:
        def __init__(self) -> None:
            self.events: list[Event] = []

        def on_event(self, event: Event) -> None:
            self.events.append(event)

    recorder = Recorder()
    orchestrator = _build_orchestrator(tmp_path, compactor=compactor)
    assert await orchestrator.run_manual_compaction(
        "session-1", event_handler=recorder, wait=False
    ) == {"status": "accepted"}
    await compactor.started.wait()
    task = orchestrator._compaction_tasks["session-1"].task
    task.cancel()
    assert isinstance((await asyncio.gather(task, return_exceptions=True))[0], asyncio.CancelledError)
    assert [event.type for event in recorder.events] == ["compaction:abort"]
    history = orchestrator._session_manager.history_store("session-1").appended
    assert len(history) == 1
    assert history[0]["data"] == {
        "compaction_id": recorder.events[0].payload["compaction_id"],
        "trigger": "manual",
        "status": "interrupted",
        "failure_reason": "user_cancel",
    }


def test_manual_failure_does_not_create_branch_from_committed_success(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path)
    parent = store.append({"kind": "message", "message": {"role": "user", "content": "hi"}})
    success = store.append({"kind": "compaction", "data": {"compaction_id": "cmp-1"}})

    _record_manual_failure(store, "cmp-1", "整理失败")

    entries = store.entries(materialize_external=False)
    assert [entry["kind"] for entry in entries] == ["message", "compaction"]
    assert entries[-1]["parent_id"] == parent
    assert entries[-1]["id"] == success
    assert store.branches == [success]


@pytest.mark.asyncio
async def test_run_manual_compaction_returns_disabled_when_compaction_is_off(tmp_path: Path) -> None:
    compactor = _DisabledCompactor()
    orchestrator = _build_orchestrator(tmp_path, compactor=compactor)

    result = await orchestrator.run_manual_compaction("session-1")

    assert result == {"status": "disabled", "message": "压缩已禁用（COMPACTION_RATIO=0）"}
    assert compactor.run_calls == []


@pytest.mark.asyncio
async def test_run_manual_compaction_returns_409_when_chat_is_running(tmp_path: Path) -> None:
    orchestrator = _build_orchestrator(tmp_path, compactor=_ManualCompactor())
    running_task = asyncio.create_task(asyncio.sleep(60))
    orchestrator._running_tasks["session-1"] = running_task

    with pytest.raises(ManualCompactionConflictError, match="会话正在对话中，请等待结束后再整理"):
        await orchestrator.run_manual_compaction("session-1")

    running_task.cancel()
    with contextlib.suppress(asyncio.CancelledError):
        await running_task


@pytest.mark.asyncio
async def test_run_manual_compaction_returns_409_during_checkpoint_restore(
    tmp_path: Path,
) -> None:
    orchestrator = _build_orchestrator(tmp_path, compactor=_ManualCompactor())
    orchestrator._file_checkpoint_operations.add("session-1")

    with pytest.raises(ManualCompactionConflictError, match="正在执行回溯"):
        await orchestrator.run_manual_compaction("session-1")


@pytest.mark.asyncio
async def test_run_manual_compaction_returns_409_while_chat_is_preparing(
    tmp_path: Path,
) -> None:
    orchestrator = _build_orchestrator(tmp_path, compactor=_ManualCompactor())
    orchestrator._chat_entry_operations.add("session-1")

    with pytest.raises(ManualCompactionConflictError, match="会话正在对话中"):
        await orchestrator.run_manual_compaction("session-1")


@pytest.mark.asyncio
async def test_run_manual_compaction_returns_409_when_same_session_is_already_compacting(
    tmp_path: Path,
) -> None:
    gate = asyncio.Event()
    compactor = _ManualCompactor(gate=gate)
    orchestrator = _build_orchestrator(tmp_path, compactor=compactor)

    first_task = asyncio.create_task(orchestrator.run_manual_compaction("session-1"))
    await compactor.started.wait()

    with pytest.raises(ManualCompactionConflictError, match="已有压缩任务进行中"):
        await orchestrator.run_manual_compaction("session-1")

    gate.set()
    await first_task


@pytest.mark.asyncio
async def test_chat_rejects_new_run_while_manual_compaction_is_active(tmp_path: Path) -> None:
    gate = asyncio.Event()
    compactor = _ManualCompactor(gate=gate)
    orchestrator = _build_orchestrator(tmp_path, compactor=compactor)

    compaction_task = asyncio.create_task(orchestrator.run_manual_compaction("session-1"))
    await compactor.started.wait()

    engine = SimpleNamespace(_chat_orchestrator=orchestrator)
    with pytest.raises(RuntimeError, match="is being compacted"):
        with CheckpointHelperMixin._chat_operation(engine, "session-1"):
            pytest.fail("chat preparation must not start during compaction")

    gate.set()
    await compaction_task


@pytest.mark.asyncio
async def test_run_manual_compaction_cleans_task_registry_after_success(tmp_path: Path) -> None:
    compactor = _ManualCompactor()
    orchestrator = _build_orchestrator(tmp_path, compactor=compactor)

    first = await orchestrator.run_manual_compaction("session-1")
    assert orchestrator._compaction_tasks == {}

    compactor.result = CompactionResult(
        compaction_id="cmp-2",
        new_branch_tip="cmp-tip-2",
        summary_text="summary 2",
        archived_files=[],
        tokens_before=120,
        tokens_after=45,
    )
    second = await orchestrator.run_manual_compaction("session-1")

    assert first.compaction_id == "cmp-1"
    assert second.compaction_id == "cmp-2"
    assert orchestrator._compaction_tasks == {}
    assert len(compactor.run_calls) == 2
