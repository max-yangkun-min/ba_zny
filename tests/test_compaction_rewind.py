from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest

from tests._helpers.history import without_timestamps

from blade_agent.host.sessions import ContextBuilder, JsonlHistoryStore
from blade_agent.host.sessions.compaction import CompactionConfig, Compactor
from blade_agent.host.sessions.compaction.archive import Archiver
from blade_agent.host.sessions.compaction.summarizer import Summarizer


def _append_message(
    store: JsonlHistoryStore,
    role: str,
    content: str,
    *,
    name: str | None = None,
    tool_call_id: str | None = None,
) -> str:
    message: dict[str, Any] = {"role": role, "content": content}
    if name is not None:
        message["name"] = name
    if tool_call_id is not None:
        message["tool_call_id"] = tool_call_id
    return store.append({"kind": "message", "message": message})


class _StaticSummaryLLM:
    default_model = "static-summary"

    async def complete(self, messages, *, config=None, **kwargs):  # type: ignore[no-untyped-def]
        del messages, config, kwargs
        return {"content": "## 用户目标\n- 继续执行\n\n## 约束与偏好\n- (无)\n\n## 进展\n### 已完成\n- [x] 压缩历史\n\n### 进行中\n- [ ] 继续下一步\n\n### 受阻\n- (无)\n\n## 关键决策\n- **保留摘要**：减少上下文\n\n## 下一步\n1. 继续执行\n\n## 关键上下文\n- (无)"}


def _build_compactor(store: JsonlHistoryStore, session_dir: Path) -> Compactor:
    return Compactor(
        history_store=store,
        context_builder=ContextBuilder(store),
        archiver=Archiver(session_dir),
        summarizer=Summarizer(_StaticSummaryLLM()),
        config=CompactionConfig(ratio=0.75, context_window=80_000),
        event_handler=None,
    )


def _seed_long_history(store: JsonlHistoryStore) -> tuple[str, str]:
    user1 = _append_message(store, "user", "A" * 18_000)
    _append_message(store, "assistant", "B" * 18_000)
    store.append(
        {
            "kind": "message",
            "message": {
                "role": "assistant",
                "content": None,
                "tool_calls": [
                    {
                        "id": "call-1",
                        "type": "function",
                        "function": {"name": "RunSkillTool", "arguments": "{}"},
                    }
                ],
            },
        }
    )
    _append_message(store, "tool", "x" * 12_000, tool_call_id="call-1")
    store.append(
        {
            "kind": "message",
            "message": {
                "role": "assistant",
                "content": "已有 _usage",
                "_usage": {"prompt_tokens": 52_000},
            },
        }
    )
    user2 = _append_message(store, "user", "C" * 18_000)
    _append_message(store, "assistant", "D" * 18_000)
    return user1, user2


@pytest.mark.asyncio
async def test_rewind_before_compaction_branch_rebuilds_full_history_without_compaction(
    tmp_path: Path,
) -> None:
    session_dir = tmp_path / "session"
    store = JsonlHistoryStore(session_dir, local_writes=True)
    _user1, user2 = _seed_long_history(store)
    compactor = _build_compactor(store, session_dir)

    result = await compactor.run(
        session_id="session-1",
        branch_tip=store.active_branch,
        cancel_event=asyncio.Event(),
        trigger="manual",
    )

    store.checkout(user2, "before")
    _append_message(store, "user", "新分支问题")
    context = without_timestamps(ContextBuilder(store).build_llm_context(branch_tip=store.active_branch))

    assert result.compaction_id
    assert all("<compaction-summary>" not in str(message.get("content")) for message in context)
    assert context[-1]["content"] == "新分支问题"
    assert len(context) >= 3


@pytest.mark.asyncio
async def test_rewind_after_compaction_branch_keeps_compaction_and_archive_accessible(
    tmp_path: Path,
) -> None:
    session_dir = tmp_path / "session"
    store = JsonlHistoryStore(session_dir, local_writes=True)
    _seed_long_history(store)
    compactor = _build_compactor(store, session_dir)

    result = await compactor.run(
        session_id="session-1",
        branch_tip=store.active_branch,
        cancel_event=asyncio.Event(),
        trigger="manual",
    )

    store.checkout(result.new_branch_tip, "turn_end")
    _append_message(store, "user", "沿用整理后的上下文")
    context = without_timestamps(ContextBuilder(store).build_llm_context(branch_tip=store.active_branch))
    compaction_entry = store.entries(branch_tip=result.new_branch_tip)[-1]
    archived = compaction_entry["data"]["archived_files"]

    assert "<compaction-summary>" in context[0]["content"]
    assert context[-1]["content"] == "沿用整理后的上下文"
    assert archived
    assert (session_dir / archived[0]["relative_path"]).exists()


@pytest.mark.asyncio
async def test_compacting_again_on_new_branch_creates_new_archive_without_touching_old_one(
    tmp_path: Path,
) -> None:
    session_dir = tmp_path / "session"
    store = JsonlHistoryStore(session_dir, local_writes=True)
    _seed_long_history(store)
    compactor = _build_compactor(store, session_dir)
    first = await compactor.run(
        session_id="session-1",
        branch_tip=store.active_branch,
        cancel_event=asyncio.Event(),
        trigger="manual",
    )

    store.checkout(first.new_branch_tip, "turn_end")
    _append_message(store, "user", "E" * 18_000)
    store.append(
        {
            "kind": "message",
            "message": {
                "role": "assistant",
                "content": "F" * 18_000,
                "_usage": {"prompt_tokens": 52_000},
            },
        }
    )
    _append_message(store, "user", "G" * 18_000)
    store.append(
        {
            "kind": "message",
            "message": {
                "role": "assistant",
                "content": "H" * 18_000,
                "_usage": {"prompt_tokens": 64_000},
            },
        }
    )

    second = await compactor.run(
        session_id="session-1",
        branch_tip=store.active_branch,
        cancel_event=asyncio.Event(),
        trigger="manual",
    )

    assert second.compaction_id != first.compaction_id
    assert (session_dir / f"archive/{first.compaction_id}").exists()
    assert (session_dir / f"archive/{second.compaction_id}").exists()
