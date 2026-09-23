from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.host.sessions.compaction import CompactionConfig, Compactor
from blade_agent.host.sessions.compaction.archive import Archiver
from blade_agent.host.sessions.compaction.summarizer import Summarizer
from blade_agent.host.sessions.compaction.types import SummarizerError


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


class _FakeLLMClient:
    default_model = "fake-model"

    def __init__(self, responses: list[Any]) -> None:
        self.responses = list(responses)

    async def complete(self, messages, *, config=None, **kwargs):  # type: ignore[no-untyped-def]
        del messages, config, kwargs
        response = self.responses.pop(0)
        if isinstance(response, BaseException):
            raise response
        if isinstance(response, dict):
            return response
        return {"content": str(response)}


class _InMemoryHistoryStore:
    def __init__(self) -> None:
        self._entries: list[dict[str, Any]] = []
        self._by_id: dict[str, dict[str, Any]] = {}
        self._active_branch: str | None = None
        self._next_id = 1

    def append(self, entry: dict[str, Any], *, branch_tip: str | None = None) -> str:
        raw = dict(entry)
        entry_id = str(raw.get("id") or self._next_id)
        self._next_id += 1
        raw["id"] = entry_id
        raw.setdefault("parent_id", branch_tip if branch_tip is not None else self._active_branch)
        self._entries.append(raw)
        self._by_id[entry_id] = raw
        self._active_branch = entry_id
        return entry_id

    def entries(self, *, branch_tip: str | None = None) -> list[dict[str, Any]]:
        chain: list[dict[str, Any]] = []
        current = branch_tip if branch_tip is not None else self._active_branch
        seen: set[str] = set()
        while current and current not in seen:
            seen.add(current)
            entry = self._by_id.get(current)
            if entry is None:
                break
            chain.append(json.loads(json.dumps(entry, ensure_ascii=False)))
            parent_id = entry.get("parent_id")
            current = parent_id if isinstance(parent_id, str) else None
        chain.reverse()
        return chain

    @property
    def active_branch(self) -> str | None:
        return self._active_branch


class _ContextBuilder:
    def __init__(self, history_store: _InMemoryHistoryStore) -> None:
        self._history_store = history_store

    def build_llm_context(self, *, branch_tip: str | None = None) -> list[dict[str, Any]]:
        return [
            dict(entry["message"])
            for entry in self.build_llm_context_entries(branch_tip=branch_tip)
        ]

    def build_llm_context_entries(self, *, branch_tip: str | None = None) -> list[dict[str, Any]]:
        messages: list[dict[str, Any]] = []
        for entry in self._history_store.entries(branch_tip=branch_tip):
            if entry.get("kind") not in {"message", "planning_summary", "compaction"}:
                continue
            message = entry.get("message")
            if isinstance(message, dict):
                messages.append(dict(entry))
        return messages


def _build_compactor(
    tmp_path: Path,
    *,
    responses: list[Any],
    archive_tool: bool = False,
) -> tuple[Compactor, _InMemoryHistoryStore, Path]:
    session_dir = tmp_path / "session"
    session_dir.mkdir(parents=True, exist_ok=True)
    history_store = _InMemoryHistoryStore()
    entries = _history_entries()
    if archive_tool:
        entries[1]["message"]["tool_calls"] = [
            {"id": "skill-1", "function": {"name": "RunSkillTool", "arguments": "{}"}}
        ]
        entries[2]["message"] = {
            "role": "tool",
            "tool_call_id": "skill-1",
            "content": "不可重复的工具结果" * 2_000,
        }
    for entry in entries:
        history_store.append(entry)
    compactor = Compactor(
        history_store=history_store,
        context_builder=_ContextBuilder(history_store),
        archiver=Archiver(session_dir),
        summarizer=Summarizer(_FakeLLMClient(responses)),
        config=CompactionConfig(ratio=0.75, context_window=80_000),
        event_handler=None,
    )
    return compactor, history_store, session_dir


@pytest.mark.asyncio
async def test_first_summarize_failure_sets_consecutive_failures_to_one(tmp_path: Path) -> None:
    compactor, history_store, session_dir = _build_compactor(
        tmp_path,
        responses=[RuntimeError("boom"), RuntimeError("boom"), RuntimeError("boom")],
    )

    with pytest.raises(SummarizerError):
        await compactor.run(
            session_id="session-1",
            branch_tip=history_store.active_branch,
            cancel_event=asyncio.Event(),
            trigger="manual",
        )

    state = json.loads((session_dir / "compaction_state.json").read_text(encoding="utf-8"))
    assert state["consecutive_failures"] == 1
    assert all(entry.get("kind") != "compaction" for entry in history_store.entries())


@pytest.mark.asyncio
async def test_second_consecutive_failure_sets_consecutive_failures_to_two(tmp_path: Path) -> None:
    compactor, history_store, session_dir = _build_compactor(
        tmp_path,
        responses=[RuntimeError("boom")] * 6,
    )

    for _ in range(2):
        with pytest.raises(SummarizerError):
            await compactor.run(
                session_id="session-1",
                branch_tip=history_store.active_branch,
                cancel_event=asyncio.Event(),
                trigger="manual",
            )

    state = json.loads((session_dir / "compaction_state.json").read_text(encoding="utf-8"))
    assert state["consecutive_failures"] == 2


@pytest.mark.asyncio
async def test_third_manual_failure_still_raises_and_keeps_counter(
    tmp_path: Path,
) -> None:
    compactor, history_store, session_dir = _build_compactor(
        tmp_path,
        responses=[RuntimeError("boom")] * 9,
    )

    for _ in range(2):
        with pytest.raises(SummarizerError):
            await compactor.run(
                session_id="session-1",
                branch_tip=history_store.active_branch,
                cancel_event=asyncio.Event(),
                trigger="manual",
            )
    with pytest.raises(SummarizerError):
        await compactor.run(
            session_id="session-1",
            branch_tip=history_store.active_branch,
            cancel_event=asyncio.Event(),
            trigger="manual",
        )

    state = json.loads((session_dir / "compaction_state.json").read_text(encoding="utf-8"))
    assert state["consecutive_failures"] == 3
    assert all(entry.get("kind") != "compaction" for entry in history_store.entries())


@pytest.mark.asyncio
async def test_third_forced_retry_failure_uses_fallback_and_resets_counter(
    tmp_path: Path,
) -> None:
    compactor, history_store, session_dir = _build_compactor(
        tmp_path,
        responses=[RuntimeError("boom")] * 9,
    )

    for _ in range(2):
        with pytest.raises(SummarizerError):
            await compactor.run(
                session_id="session-1",
                branch_tip=history_store.active_branch,
                cancel_event=asyncio.Event(),
                trigger="forced_retry",
            )
    result = await compactor.run(
        session_id="session-1",
        branch_tip=history_store.active_branch,
        cancel_event=asyncio.Event(),
        trigger="forced_retry",
    )

    final_entry = history_store.entries(branch_tip=result.new_branch_tip)[-1]
    state = json.loads((session_dir / "compaction_state.json").read_text(encoding="utf-8"))
    assert final_entry["data"]["fallback_applied"] is True
    assert final_entry["data"]["trigger"] == "forced_retry"
    assert "<compaction-summary>" in final_entry["message"]["content"]
    assert "早期对话未能生成摘要" in final_entry["message"]["content"]
    assert state["consecutive_failures"] == 0


@pytest.mark.asyncio
async def test_failed_summary_fallback_preserves_prepared_archive(tmp_path: Path) -> None:
    compactor, history_store, session_dir = _build_compactor(
        tmp_path,
        responses=[RuntimeError("boom")] * 3,
        archive_tool=True,
    )
    events: list[Any] = []
    compactor._event_handler = SimpleNamespace(on_event=events.append)

    for _ in range(2):
        with pytest.raises(SummarizerError):
            await compactor.run(
                session_id="session-1",
                branch_tip=history_store.active_branch,
                cancel_event=asyncio.Event(),
                trigger="forced_retry",
            )
        assert not list((session_dir / "archive").iterdir())
    result = await compactor.run(
        session_id="session-1",
        branch_tip=history_store.active_branch,
        cancel_event=asyncio.Event(),
        trigger="forced_retry",
    )

    assert len(result.archived_files) == 1
    archived_file = result.archived_files[0]
    archive_path = session_dir / archived_file.relative_path
    assert "不可重复的工具结果" in archive_path.read_text(encoding="utf-8")
    entry = history_store.entries(branch_tip=result.new_branch_tip)[-1]
    assert entry["data"]["archived_files"][0]["relative_path"] == archived_file.relative_path
    assert archived_file.relative_path in entry["message"]["content"]
    end_event = next(event for event in reversed(events) if event.type == "compaction:end")
    assert end_event.payload["archived_files"] == entry["data"]["archived_files"]
    assert end_event.payload["archived_count"] == len(result.archived_files)
    assert not list((session_dir / "archive").glob(".tmp-*"))


@pytest.mark.asyncio
async def test_failed_summary_fallback_rolls_back_if_history_append_fails(tmp_path: Path) -> None:
    compactor, history_store, session_dir = _build_compactor(
        tmp_path,
        responses=[RuntimeError("boom")],
        archive_tool=True,
    )
    compactor._save_state(2)

    def fail_append(entry: dict[str, Any], *, branch_tip: str | None = None) -> str:
        raise RuntimeError("history append failed")

    history_store.append = fail_append  # type: ignore[method-assign]
    with pytest.raises(RuntimeError, match="history append failed"):
        await compactor.run(
            session_id="session-1",
            branch_tip=history_store.active_branch,
            cancel_event=asyncio.Event(),
            trigger="forced_retry",
        )
    assert not list((session_dir / "archive").iterdir())


@pytest.mark.asyncio
async def test_cancelled_summary_fallback_discards_prepared_archive(tmp_path: Path) -> None:
    compactor, history_store, session_dir = _build_compactor(
        tmp_path,
        responses=[RuntimeError("boom")] * 3,
        archive_tool=True,
    )
    events: list[Any] = []
    compactor._event_handler = SimpleNamespace(on_event=events.append)
    for _ in range(2):
        with pytest.raises(SummarizerError):
            await compactor.run(
                session_id="session-1",
                branch_tip=history_store.active_branch,
                cancel_event=asyncio.Event(),
                trigger="forced_retry",
            )

    original_count = compactor._count_tokens_async
    fallback_count_started = asyncio.Event()

    async def pause_fallback_count(messages: list[dict[str, Any]]) -> int:
        if messages[0]["content"].startswith("<compaction-summary>"):
            fallback_count_started.set()
            await asyncio.Future()
        return await original_count(messages)

    compactor._count_tokens_async = pause_fallback_count  # type: ignore[method-assign]
    task = asyncio.create_task(
        compactor.run(
            session_id="session-1",
            branch_tip=history_store.active_branch,
            cancel_event=asyncio.Event(),
            trigger="forced_retry",
        )
    )
    await asyncio.wait_for(fallback_count_started.wait(), timeout=5)
    assert list((session_dir / "archive").glob(".tmp-*"))
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert not list((session_dir / "archive").iterdir())
    assert all(entry.get("kind") != "compaction" for entry in history_store.entries())
    assert events[-1].type == "compaction:abort"


@pytest.mark.asyncio
async def test_success_resets_failure_counter_to_zero(tmp_path: Path) -> None:
    compactor, history_store, session_dir = _build_compactor(
        tmp_path,
        responses=[
            RuntimeError("boom"),
            "## 用户目标\n- 成功整理",
        ],
    )

    with pytest.raises(SummarizerError):
        await compactor.run(
            session_id="session-1",
            branch_tip=history_store.active_branch,
            cancel_event=asyncio.Event(),
            trigger="manual",
        )
    await compactor.run(
        session_id="session-1",
        branch_tip=history_store.active_branch,
        cancel_event=asyncio.Event(),
        trigger="manual",
    )

    state = json.loads((session_dir / "compaction_state.json").read_text(encoding="utf-8"))
    assert state["consecutive_failures"] == 0
