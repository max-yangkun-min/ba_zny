from __future__ import annotations

import asyncio
import json
from typing import Any
from pathlib import Path

import pytest

from blade_agent.host.sessions.compaction import CompactionConfig, TokenCountResult
from blade_agent.host.sessions.compaction.archive import Archiver
from blade_agent.host.sessions.compaction.compactor import _with_rehydrated_context
from blade_agent.host.sessions.compaction.types import CompactionSkipped, SummarizerError
from blade_agent.host.sessions.context import ContextBuilder


def _history_entries() -> list[dict]:
    """
    构造的历史：user → assistant → assistant(调 RunSkillTool) → tool(RunSkillTool 结果) → assistant → user → assistant。
    归档规则只接受 RunSkillTool 的大结果，所以中间 tool 必须有前置 assistant.tool_calls 结构。
    """
    return [
        {"kind": "message", "message": {"role": "user", "content": "A" * 18_000}},
        {"kind": "message", "message": {"role": "assistant", "content": "B" * 18_000}},
        {
            "kind": "message",
            "message": {
                "role": "assistant",
                "content": None,
                "tool_calls": [
                    {
                        "id": "call-skill-1",
                        "type": "function",
                        "function": {"name": "RunSkillTool", "arguments": "{}"},
                    }
                ],
            },
        },
        {
            "kind": "message",
            "message": {
                "role": "tool",
                "tool_call_id": "call-skill-1",
                "content": "x" * 12_000,
            },
        },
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


def _single_turn_read_burst_entries(count: int = 10) -> list[dict]:
    tool_calls = [
        {
            "id": f"read-{index}",
            "type": "function",
            "function": {
                "name": "Read",
                "arguments": f'{{"file_path":"/root/智能助手工作空间/session-1/iran_papers_pdf_bundle/{index}.pdf"}}',
            },
        }
        for index in range(1, count + 1)
    ]
    entries: list[dict] = [
        {"kind": "message", "message": {"role": "user", "content": "基于十篇伊朗论文写综述"}},
        {"kind": "message", "message": {"role": "assistant", "content": "", "tool_calls": tool_calls}},
    ]
    entries.extend(
        {
            "kind": "message",
            "message": {
                "role": "tool",
                "tool_call_id": f"read-{index}",
                "content": "PDF正文 " + ("内容" * 7000),
            },
        }
        for index in range(1, count + 1)
    )
    return entries


class BrokenWriteArchiver(Archiver):
    def write(self, plan, messages, compaction_id):  # type: ignore[override]
        txn = super().write(plan, messages, compaction_id)
        self.rollback(txn)
        raise OSError("disk full")


class AppendFailHistoryStore:
    def __init__(self, base_store) -> None:
        self._base_store = base_store

    def append(self, entry, *, branch_tip=None):
        if entry.get("kind") == "compaction":
            raise RuntimeError("append failed")
        return self._base_store.append(entry, branch_tip=branch_tip)

    def entries(self, *, branch_tip=None):
        return self._base_store.entries(branch_tip=branch_tip)

    @property
    def active_branch(self):
        return self._base_store.active_branch


class FixedTokenCounter:
    def __init__(self, tokens: int) -> None:
        self.tokens = tokens
        self.calls: list[list[dict]] = []

    def count_messages(self, messages: list[dict]) -> TokenCountResult:
        self.calls.append(messages)
        return TokenCountResult(tokens=self.tokens, method="exact", model="fixed")


@pytest.mark.asyncio
async def test_compactor_run_success(fake_compactor) -> None:
    fixture = fake_compactor(history_entries=_history_entries(), responses=["## 用户目标\n- 完成整理"])
    result = await fixture.compactor.run(
        session_id="session-1",
        branch_tip=fixture.history_store.active_branch,
        cancel_event=asyncio.Event(),
        trigger="manual",
    )
    entries = fixture.history_store.entries(branch_tip=result.new_branch_tip)
    compaction_entry = entries[-1]
    assert compaction_entry["message"]["role"] == "user"
    assert compaction_entry["message"]["content"].startswith("<compaction-summary>")
    assert compaction_entry["data"]["summary_range"] == {
        "start_entry_id": "1",
        "end_entry_id": "5",
    }
    assert result.archived_files
    for archived_file in result.archived_files:
        assert (fixture.session_dir / archived_file.relative_path).exists()
    state = json.loads((fixture.session_dir / "compaction_state.json").read_text(encoding="utf-8"))
    assert state["consecutive_failures"] == 0
    assert [event.type for event in fixture.event_handler.events] == ["compaction:start", "compaction:end"]


@pytest.mark.asyncio
async def test_compactor_maps_message_cut_to_context_entries_with_tool_results(
    fake_compactor,
) -> None:
    history_entries = [
        {"kind": "message", "message": {"role": "user", "content": "summarize this turn"}},
        {
            "kind": "message",
            "message": {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "id": "fork-call-1",
                        "type": "function",
                        "function": {"name": "fork:Agent", "arguments": "{}"},
                    },
                    {
                        "id": "fork-call-2",
                        "type": "function",
                        "function": {"name": "fork:Agent", "arguments": "{}"},
                    },
                ],
            },
        },
        {
            "kind": "tool_result",
            "loop_name": "root",
            "data": {"tool_call_id": "fork-call-1", "content": "first fork result"},
        },
        {
            "kind": "tool_result",
            "loop_name": "root",
            "data": {"tool_call_id": "fork-call-2", "content": "second fork result"},
        },
        {"kind": "message", "message": {"role": "user", "content": "keep this turn"}},
        {"kind": "message", "message": {"role": "assistant", "content": "kept answer"}},
    ]
    base = fake_compactor(history_entries=history_entries)
    context_builder = ContextBuilder(base.history_store)
    fixture = fake_compactor(
        history_entries=[],
        responses=["## 用户目标\n- compacted"],
        history_store=base.history_store,
        context_builder=context_builder,
        config=CompactionConfig(ratio=0.5, context_window=40_000),
        token_counter=FixedTokenCounter(tokens=30_000),
    )

    result = await fixture.compactor.run(
        session_id="session-1",
        branch_tip=fixture.history_store.active_branch,
        cancel_event=asyncio.Event(),
        trigger="manual",
    )

    final_entry = fixture.history_store.entries(branch_tip=result.new_branch_tip)[-1]
    assert final_entry["data"]["summary_range"] == {
        "start_entry_id": "1",
        "end_entry_id": "4",
    }
    context = fixture.context_builder.build_llm_context(branch_tip=result.new_branch_tip)
    assert [message.get("role") for message in context] == ["user", "user", "assistant"]
    assert all(message.get("role") != "tool" for message in context)

    summarize_prompt = fixture.llm.calls[0]["messages"][-1]["content"]
    assert "first fork result" in summarize_prompt, "fork tool results must be included in summarization input"
    assert "second fork result" in summarize_prompt


@pytest.mark.asyncio
async def test_compactor_inline_archives_single_turn_read_burst(
    fake_compactor,
    isolated_session_dir: Path,
) -> None:
    fixture = fake_compactor(
        history_entries=_single_turn_read_burst_entries(),
        archiver=Archiver(
            isolated_session_dir,
            artifacts_root=isolated_session_dir / ".agent" / "artifacts",
        ),
        config=CompactionConfig(ratio=0.5, context_window=20_000),
    )

    result = await fixture.compactor.run(
        session_id="session-1",
        branch_tip=fixture.history_store.active_branch,
        cancel_event=asyncio.Event(),
        trigger="auto",
    )

    entries = fixture.history_store.entries(branch_tip=result.new_branch_tip)
    archive_entry = entries[-1]
    assert archive_entry["kind"] == "tool_result_archive"
    assert len(archive_entry["data"]["archived_tool_calls"]) == 10
    assert result.summary_text == "<compaction-summary>\n已归档 10 个大型工具结果。\n</compaction-summary>"
    assert all(
        (fixture.session_dir / archived_file.relative_path).exists()
        for archived_file in result.archived_files
    )
    assert [event.type for event in fixture.event_handler.events] == ["compaction:start", "compaction:end"]


@pytest.mark.asyncio
async def test_compactor_skips_inline_archive_before_threshold(
    fake_compactor,
    isolated_session_dir: Path,
) -> None:
    fixture = fake_compactor(
        history_entries=_single_turn_read_burst_entries(count=8),
        archiver=Archiver(
            isolated_session_dir,
            artifacts_root=isolated_session_dir / ".agent" / "artifacts",
        ),
        config=CompactionConfig(ratio=0.75, context_window=128_000),
    )

    with pytest.raises(CompactionSkipped, match="history too short"):
        await fixture.compactor.run(
            session_id="session-1",
            branch_tip=fixture.history_store.active_branch,
            cancel_event=asyncio.Event(),
            trigger="auto",
        )

    artifact_root = isolated_session_dir / ".agent" / "artifacts"
    assert not artifact_root.exists() or not any(artifact_root.iterdir())


@pytest.mark.asyncio
async def test_compactor_inline_archive_falls_back_when_still_over_budget(
    fake_compactor,
    isolated_session_dir: Path,
) -> None:
    fixture = fake_compactor(
        history_entries=_single_turn_read_burst_entries(count=10),
        archiver=Archiver(
            isolated_session_dir,
            artifacts_root=isolated_session_dir / ".agent" / "artifacts",
        ),
        config=CompactionConfig(ratio=0.5, context_window=1_000),
    )

    with pytest.raises(CompactionSkipped, match="保留当前请求"):
        await fixture.compactor.run(
            session_id="session-1",
            branch_tip=fixture.history_store.active_branch,
            cancel_event=asyncio.Event(),
            trigger="auto",
        )
    assert not list((fixture.session_dir / ".agent" / "artifacts").glob(".tmp-*"))


@pytest.mark.asyncio
async def test_compactor_run_cancel_rolls_back(fake_compactor) -> None:
    fixture = fake_compactor(history_entries=_history_entries(), responses=[asyncio.CancelledError()])
    with pytest.raises(asyncio.CancelledError):
        await fixture.compactor.run(
            session_id="session-1",
            branch_tip=fixture.history_store.active_branch,
            cancel_event=asyncio.Event(),
            trigger="manual",
        )
    assert fixture.history_store.entries(branch_tip=fixture.history_store.active_branch)[-1]["kind"] != "compaction"
    assert not list((fixture.session_dir / "archive").glob("*"))
    assert [event.type for event in fixture.event_handler.events][-1] == "compaction:abort"


def test_rehydrated_context_precedes_current_direct_user() -> None:
    context = {
        "role": "user",
        "content": "当前工作环境",
        "_context": True,
        "_entry_id": "context-1",
    }
    current_user = {
        "role": "user",
        "content": "当前请求",
        "_entry_id": "user-1",
    }

    rebuilt = _with_rehydrated_context(
        [current_user],
        [context],
        [context],
    )

    assert [message["content"] for message in rebuilt] == [
        "当前工作环境",
        "当前请求",
    ]


@pytest.mark.asyncio
async def test_compactor_write_failure_rolls_back_and_increments_failure_count(fake_compactor, isolated_session_dir: Path) -> None:
    fixture = fake_compactor(
        history_entries=_history_entries(),
        responses=["unused"],
        archiver=BrokenWriteArchiver(isolated_session_dir),
    )
    with pytest.raises(OSError):
        await fixture.compactor.run(
            session_id="session-1",
            branch_tip=fixture.history_store.active_branch,
            cancel_event=asyncio.Event(),
            trigger="manual",
        )
    state = json.loads((fixture.session_dir / "compaction_state.json").read_text(encoding="utf-8"))
    assert state["consecutive_failures"] == 1
    assert not list((fixture.session_dir / "archive").glob(".tmp-*"))


@pytest.mark.asyncio
async def test_compactor_summarize_failure_rolls_back_and_increments_failure_count(fake_compactor) -> None:
    fixture = fake_compactor(
        history_entries=_history_entries(),
        responses=[RuntimeError("boom"), RuntimeError("boom"), RuntimeError("boom")],
    )
    with pytest.raises(SummarizerError):
        await fixture.compactor.run(
            session_id="session-1",
            branch_tip=fixture.history_store.active_branch,
            cancel_event=asyncio.Event(),
            trigger="manual",
        )
    state = json.loads((fixture.session_dir / "compaction_state.json").read_text(encoding="utf-8"))
    assert state["consecutive_failures"] == 1
    assert not list((fixture.session_dir / "archive").glob("*.tmp-*"))


@pytest.mark.asyncio
async def test_compactor_append_failure_rolls_back_and_increments_failure_count(fake_compactor) -> None:
    base = fake_compactor(history_entries=_history_entries(), responses=["## 用户目标\n- ok"])
    history_store = AppendFailHistoryStore(base.history_store)
    fixture = fake_compactor(
        history_entries=[],
        responses=["## 用户目标\n- ok"],
        history_store=history_store,
        context_builder=base.context_builder,
    )
    with pytest.raises(RuntimeError):
        await fixture.compactor.run(
            session_id="session-1",
            branch_tip=base.history_store.active_branch,
            cancel_event=asyncio.Event(),
            trigger="manual",
        )
    state = json.loads((fixture.session_dir / "compaction_state.json").read_text(encoding="utf-8"))
    assert state["consecutive_failures"] == 1
    assert not list((fixture.session_dir / "archive").glob("*.json"))


def test_compactor_should_run_false_when_planning_active(fake_compactor) -> None:
    history_entries = _history_entries() + [{"kind": "planning_enter"}]
    fixture = fake_compactor(history_entries=history_entries)
    messages = fixture.context_builder.build_llm_context(branch_tip=fixture.history_store.active_branch)
    assert fixture.compactor.should_run(messages, history_entries=history_entries) is False


def test_compactor_should_run_uses_history_usage_baseline(fake_compactor) -> None:
    history_entries = _history_entries()
    fixture = fake_compactor(
        history_entries=history_entries,
        config=CompactionConfig(ratio=0.5, context_window=80_000),
    )

    messages = fixture.context_builder.build_llm_context(
        branch_tip=fixture.history_store.active_branch
    )

    assert fixture.compactor.should_run(messages) is False
    assert fixture.compactor.should_run(messages, history_entries=history_entries) is True


def test_compactor_should_run_uses_injected_token_counter(fake_compactor) -> None:
    counter = FixedTokenCounter(tokens=9_000)
    fixture = fake_compactor(
        history_entries=[{"kind": "message", "message": {"role": "user", "content": "短消息"}}],
        config=CompactionConfig(ratio=0.5, context_window=10_000),
        token_counter=counter,
    )
    messages = fixture.context_builder.build_llm_context(
        branch_tip=fixture.history_store.active_branch
    )

    assert fixture.compactor.should_run(messages) is True
    assert counter.calls == [messages]


def test_compactor_should_run_ignores_internal_reasoning_details(fake_compactor) -> None:
    history_entries = [
        {
            "kind": "message",
            "message": {
                "role": "assistant",
                "content": "done",
                "_reasoning_details": [
                    {
                        "type": "reasoning.text",
                        "text": "x" * 100_000,
                        "format": "unknown",
                        "index": 0,
                    }
                ],
            },
        }
    ]
    fixture = fake_compactor(
        history_entries=history_entries,
        config=CompactionConfig(ratio=0.5, context_window=1_000),
    )
    messages = fixture.context_builder.build_llm_context(
        branch_tip=fixture.history_store.active_branch
    )

    assert fixture.compactor.should_run(messages) is False


@pytest.mark.asyncio
async def test_compactor_manual_failures_never_trigger_truncation(fake_compactor) -> None:
    fixture = fake_compactor(
        history_entries=_history_entries(),
        responses=[RuntimeError("boom")] * 9,
    )
    for _ in range(2):
        with pytest.raises(SummarizerError):
            await fixture.compactor.run(
                session_id="session-1",
                branch_tip=fixture.history_store.active_branch,
                cancel_event=asyncio.Event(),
                trigger="manual",
            )
    with pytest.raises(SummarizerError):
        await fixture.compactor.run(
            session_id="session-1",
            branch_tip=fixture.history_store.active_branch,
            cancel_event=asyncio.Event(),
            trigger="manual",
        )
    state = json.loads((fixture.session_dir / "compaction_state.json").read_text(encoding="utf-8"))
    assert state["consecutive_failures"] == 3


@pytest.mark.asyncio
async def test_compactor_raises_skipped_when_disabled_or_planning_active(fake_compactor) -> None:
    disabled = fake_compactor(
        history_entries=_history_entries(),
        config=CompactionConfig(ratio=0, context_window=80_000),
    )
    with pytest.raises(CompactionSkipped, match="compaction disabled"):
        await disabled.compactor.run(
            session_id="session-1",
            branch_tip=disabled.history_store.active_branch,
            cancel_event=asyncio.Event(),
            trigger="manual",
        )

    planning_entries = _history_entries() + [{"kind": "planning_enter"}]
    planning = fake_compactor(history_entries=planning_entries, responses=["unused"])
    with pytest.raises(CompactionSkipped, match="planning mode active"):
        await planning.compactor.run(
            session_id="session-1",
            branch_tip=planning.history_store.active_branch,
            cancel_event=asyncio.Event(),
            trigger="manual",
        )


@pytest.mark.asyncio
async def test_compactor_handles_invalid_state_file_and_fallback_append_failure(fake_compactor) -> None:
    fixture = fake_compactor(history_entries=_history_entries(), responses=[RuntimeError("boom")] * 9)
    (fixture.session_dir / "compaction_state.json").write_text("{invalid", encoding="utf-8")

    original_append = fixture.history_store.append

    def broken_append(entry, *, branch_tip=None):
        if entry.get("kind") == "compaction":
            raise RuntimeError("append failed in fallback")
        return original_append(entry, branch_tip=branch_tip)

    fixture.history_store.append = broken_append  # type: ignore[method-assign]
    for _ in range(2):
        with pytest.raises(SummarizerError):
            await fixture.compactor.run(
                session_id="session-1",
                branch_tip=fixture.history_store.active_branch,
                cancel_event=asyncio.Event(),
                trigger="manual",
            )
    with pytest.raises(SummarizerError):
        await fixture.compactor.run(
            session_id="session-1",
            branch_tip=fixture.history_store.active_branch,
            cancel_event=asyncio.Event(),
            trigger="manual",
        )
    state = json.loads((fixture.session_dir / "compaction_state.json").read_text(encoding="utf-8"))
    assert state["consecutive_failures"] == 3


def test_compactor_state_write_preserves_previous_file_when_replace_fails(
    fake_compactor,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fixture = fake_compactor(history_entries=_history_entries(), responses=["unused"])
    state_path = fixture.session_dir / "compaction_state.json"
    state_path.write_text(
        json.dumps({"consecutive_failures": 2, "last_failure_at": "2026-04-18T00:00:00+00:00"}),
        encoding="utf-8",
    )

    original_replace = Path.replace

    def broken_replace(self: Path, target: Path) -> Path:
        if self.name.startswith(".compaction_state.json.") and self.suffix == ".tmp":
            raise OSError("replace failed")
        return original_replace(self, target)

    monkeypatch.setattr(Path, "replace", broken_replace)

    with pytest.raises(OSError, match="replace failed"):
        fixture.compactor._save_state(3)

    state = json.loads(state_path.read_text(encoding="utf-8"))
    assert state["consecutive_failures"] == 2
    assert not list(fixture.session_dir.glob(".compaction_state.json.*.tmp"))


def _single_turn_history_entries() -> list[dict[str, Any]]:
    """单条用户消息引发的超长 agent 轮次（一句话触发大量工具/助手输出）。"""
    entries: list[dict[str, Any]] = [
        {"kind": "message", "message": {"role": "user", "content": "做一个大任务" + "U" * 40_000}}
    ]
    for i in range(3):
        entries.append(
            {"kind": "message", "message": {"role": "assistant", "content": f"步骤{i}" + "A" * 12_000}}
        )
    return entries


@pytest.mark.asyncio
async def test_compactor_skips_instead_of_truncating_when_no_cut_point(fake_compactor) -> None:
    """超过触发线但切不出摘要段、且未超模型窗口时：跳过，绝不无摘要截断。

    单用户轮会话（user 轮 < 2）永远切不出摘要段；历史约 24.7k tokens，
    超过触发线 20k 但低于窗口 40k——修复前这里会把整段历史替换成占位符。
    """
    fixture = fake_compactor(
        history_entries=_single_turn_history_entries(),
        responses=[],
        config=CompactionConfig(ratio=0.5, context_window=40_000),
    )
    with pytest.raises(CompactionSkipped):
        await fixture.compactor.run(
            session_id="session-1",
            branch_tip=fixture.history_store.active_branch,
            cancel_event=asyncio.Event(),
            trigger="auto",
        )
    entries = fixture.history_store.entries(branch_tip=fixture.history_store.active_branch)
    assert all(entry["kind"] != "compaction" for entry in entries), "历史不应被截断"


@pytest.mark.asyncio
async def test_compactor_rejects_forced_retry_without_cut_point(fake_compactor) -> None:
    """无切点时不能把唯一的当前 direct user 静默折叠掉。"""
    fixture = fake_compactor(
        history_entries=_single_turn_history_entries(),
        responses=[],
        config=CompactionConfig(ratio=0.5, context_window=40_000),
    )
    with pytest.raises(CompactionSkipped, match="保留当前请求"):
        await fixture.compactor.run(
            session_id="session-1",
            branch_tip=fixture.history_store.active_branch,
            cancel_event=asyncio.Event(),
            trigger="forced_retry",
        )
    assert all(
        entry.get("kind") != "compaction"
        for entry in fixture.history_store.entries(
            branch_tip=fixture.history_store.active_branch
        )
    )
    visible = fixture.context_builder.build_llm_context(
        branch_tip=fixture.history_store.active_branch
    )
    assert any("做一个大任务" in str(message.get("content")) for message in visible)


@pytest.mark.asyncio
async def test_compactor_overflow_truncation_states_reason(fake_compactor, isolated_session_dir) -> None:
    """历史超出模型窗口的保底截断：占位文案必须如实说明原因。"""
    fixture = fake_compactor(
        history_entries=_single_turn_history_entries(),
        responses=[],
        config=CompactionConfig(ratio=0.5, context_window=1_000),
    )
    with pytest.raises(CompactionSkipped, match="保留当前请求"):
        await fixture.compactor.run(
            session_id="session-1",
            branch_tip=fixture.history_store.active_branch,
            cancel_event=asyncio.Event(),
            trigger="auto",
        )


@pytest.mark.asyncio
async def test_compactor_three_failures_keep_error_private(fake_compactor, caplog) -> None:
    """手动整理失败时异常只进日志，不进入事件或会话历史。

    事件和会话历史都会流向共享观看者与 /api/share/{token} 的分享链接，
    provider 异常里可能带内部地址、请求头甚至凭据，一律不得外泄。
    """
    import logging as _logging

    fixture = fake_compactor(
        history_entries=_history_entries(),
        responses=[RuntimeError("boom-401")] * 9,
    )
    for _ in range(2):
        with pytest.raises(SummarizerError):
            await fixture.compactor.run(
                session_id="session-1",
                branch_tip=fixture.history_store.active_branch,
                cancel_event=asyncio.Event(),
                trigger="manual",
            )
    with caplog.at_level(_logging.WARNING, logger="blade_agent.host.sessions.compaction.compactor"):
        with pytest.raises(SummarizerError):
            await fixture.compactor.run(
                session_id="session-1",
                branch_tip=fixture.history_store.active_branch,
                cancel_event=asyncio.Event(),
                trigger="manual",
            )
    assert any(
        "compaction summarize failed (3/3)" in record.message and record.exc_info
        for record in caplog.records
    ), "降级时必须以 exception 级别记录被吞的异常"
    assert any(
        "boom-401" in _logging.Formatter().format(record)
        for record in caplog.records
        if record.exc_info
    ), "日志里必须有真实异常供研发排查"

    # 除日志外，任何对外通道都不得出现异常原文
    entry = fixture.history_store.entries(branch_tip=fixture.history_store.active_branch)[-1]
    error_payloads = [
        event.payload for event in fixture.event_handler.events if event.type == "compaction:error"
    ]
    for payload in error_payloads:
        assert "boom-401" not in json.dumps(payload, ensure_ascii=False), "事件会广播给共享观看者"
    assert "boom-401" not in json.dumps(entry, ensure_ascii=False), "会话历史会经分享链接外传"
    assert all(event.type != "compaction:end" for event in fixture.event_handler.events)

    assert error_payloads[-1]["reason"].startswith("摘要生成失败")
    assert entry["kind"] != "compaction"
