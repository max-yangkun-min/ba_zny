from __future__ import annotations

import asyncio
import json
from pathlib import Path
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
) -> tuple[Compactor, _InMemoryHistoryStore, Path]:
    session_dir = tmp_path / "session"
    session_dir.mkdir(parents=True, exist_ok=True)
    history_store = _InMemoryHistoryStore()
    for entry in _history_entries():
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
async def test_success_resets_failure_counter_to_zero(tmp_path: Path) -> None:
    compactor, history_store, session_dir = _build_compactor(
        tmp_path,
        responses=[
            RuntimeError("boom"),
            RuntimeError("boom"),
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
