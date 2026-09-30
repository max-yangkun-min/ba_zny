from __future__ import annotations

from datetime import datetime, timedelta, timezone
from functools import partial
import json
from pathlib import Path
import threading
from types import SimpleNamespace

import pytest

from blade_agent.server import runner_finalization as finalization
from blade_agent.host.memory import should_start_memory_review


def fixture_engine(*, memory=False, llm=None):
    session = SimpleNamespace(intent="", solution_id=None, biz_role_id=None, user_id="u", memory_enabled=memory)
    return SimpleNamespace(get_session=lambda sid: session, _get_session_llm=lambda *args: llm,
                           _memory_store=SimpleNamespace() if memory else None,
                           _memory_service=object() if memory else None)


def job(*, task="", age=0):
    return {"session_id": "s", "run_id": "r", "branch_tip": "assistant", "task": task,
            "run_spec": {"cwd": "/work"},
            "run_end": {"kind": "run_end", "status": "completed", "model": "model",
                        "plan_statuses": {"1": "done", "2": "failed"},
                        "timestamp": (datetime.now(timezone.utc) - timedelta(minutes=age)).isoformat()},
            "entries": [{"kind": "message", "id": "user",
                         "timestamp": (datetime.now(timezone.utc) - timedelta(minutes=age)).isoformat(),
                         "message": {"role": "user", "content": "请详细分析这些经营数据并给出结论"}},
                        {"kind": "message", "id": "assistant", "parent_id": "user", "message": {"role": "assistant", "content": "本轮结论"}}]}


@pytest.mark.asyncio
async def test_followup_uses_frozen_daemon_plan_and_source_conversation(monkeypatch):
    seen = []
    async def followup(llm, conversation, **kwargs):
        seen.extend(conversation)
        return {"title": "经营分析", "suggestions": ["检查趋势"], "feedback_eligible": True}
    monkeypatch.setattr(finalization, "generate_conversation_followup", followup)
    result = await finalization.generate_finalization(fixture_engine(), job())
    assert seen[0]["content"] == "请详细分析这些经营数据并给出结论"
    assert "done=1" in seen[-1]["content"] and "failed=1" in seen[-1]["content"]
    assert result["data"]["title"] == "经营分析"
    assert result["data"]["user_entry_id"] == "user"
    assert result["records"][0]["data"]["assistant_entry_id"] == "assistant"
    assert result["records"][0]["data"]["console_cwd"] == "/work"


@pytest.mark.asyncio
@pytest.mark.parametrize("status,task,roles", [
    ("failed", "", ("user", "assistant")),
    ("interrupted", "", ("user", "assistant")),
    ("waiting_for_input", "", ("user", "assistant")),
    ("completed", "", ()),
    ("completed", "", ("user",)),
    ("completed", "", ("assistant",)),
    ("completed", "memory", ("user", "assistant")),
], ids=["failed", "interrupted", "waiting", "empty", "no-assistant", "no-user", "memory-disabled"])
async def test_noop_finalization_does_not_resolve_removed_run_model(status, task, roles):
    source = job(task=task)
    source["run_end"]["status"] = status
    source["entries"] = [entry for entry in source["entries"] if entry["message"]["role"] in roles]
    engine = fixture_engine()
    def removed_model(*args):
        raise ValueError("recorded run model is no longer configured")
    engine._get_session_llm = removed_model
    assert await finalization.generate_finalization(engine, source) == {"records": [], "data": {}}


@pytest.mark.asyncio
@pytest.mark.parametrize("age,ready", [(0, False), (20, True)], ids=["deferred", "ready"])
async def test_memory_resolves_only_its_own_client(age, ready):
    event_thread = threading.get_ident()
    calls = []
    class LLM:
        async def complete(self, *args, **kwargs):
            return {"role": "assistant", "content": "no memory needed"}
    def get_llm(sid, model=None):
        assert threading.get_ident() != event_thread
        if model is not None:
            raise ValueError("recorded run model is no longer configured")
        calls.append(sid)
        return LLM()
    engine = fixture_engine(memory=True)
    engine._get_session_llm = get_llm
    if ready:
        result = await finalization.generate_finalization(engine, job(task="memory", age=age))
        assert result == {"records": [], "data": {"memory_operations": []}}
        assert calls == ["s"]
    else:
        with pytest.raises(finalization.MemoryReviewNotReady, match="idle_window"):
            await finalization.generate_finalization(engine, job(task="memory", age=age))
        assert calls == []


@pytest.mark.asyncio
async def test_completed_followup_still_requires_recorded_run_model():
    event_thread = threading.get_ident()
    def get_llm(sid, model):
        assert threading.get_ident() != event_thread
        assert (sid, model) == ("s", "model")
        raise ValueError("recorded run model is no longer configured")
    engine = fixture_engine()
    engine._get_session_llm = get_llm
    with pytest.raises(ValueError, match="no longer configured"):
        await finalization.generate_finalization(engine, job())


@pytest.mark.asyncio
async def test_followup_does_not_wait_for_memory_idle_window(monkeypatch):
    async def followup(*args, **kwargs):
        return {"recaption": "完成"}
    monkeypatch.setattr(finalization, "generate_conversation_followup", followup)
    engine = fixture_engine(memory=True)
    result = await finalization.generate_finalization(engine, job())
    assert result["next_task"] == "memory"
    assert result["records"][0]["data"]["recaption"] == "完成"
    with pytest.raises(finalization.MemoryReviewNotReady, match="idle_window"):
        await finalization.generate_finalization(engine, job(task="memory"))


@pytest.mark.asyncio
@pytest.mark.parametrize("elapsed,ready", [(0, False), (9, False), (10, True), (20, True)])
async def test_memory_idle_window_uses_frozen_run_end_after_restart(monkeypatch, elapsed, ready):
    # Real RunEndEntry wire shape; the Go producer/Writer/Consumer counterpart is
    # TestFinalizationKeepsRunEndTimeForMemoryIdleWindow.
    run_end = {"kind": "run_end", "output": "", "run_id": "r1", "status": "completed",
               "timestamp": "2026-09-30T00:00:00.123456789Z", "turns_used": 0}
    ended_at = datetime.fromisoformat(run_end["timestamp"])
    source = job(task="memory")
    source["run_id"], source["run_end"] = run_end["run_id"], run_end
    # A long task has already passed ten minutes since its user's message.
    source["entries"][0]["timestamp"] = (ended_at - timedelta(minutes=20)).isoformat()
    saved = json.dumps(source)
    monkeypatch.setattr(finalization, "should_start_memory_review", partial(
        should_start_memory_review, now=ended_at + timedelta(minutes=elapsed),
    ))
    class LLM:
        async def complete(self, *args, **kwargs):
            return {"role": "assistant", "content": "no memory needed"}

    for _ in range(2):
        # Reloading after restart retains the original end time, not a new now.
        engine = fixture_engine(memory=True, llm=LLM())
        if ready:
            result = await finalization.generate_finalization(engine, json.loads(saved))
            assert result["data"]["memory_operations"] == []
        else:
            with pytest.raises(finalization.MemoryReviewNotReady, match="idle_window_not_elapsed"):
                await finalization.generate_finalization(engine, json.loads(saved))


@pytest.mark.asyncio
async def test_memory_rejects_missing_run_end_time():
    sample = Path(__file__).resolve().parents[1] / "ba/internal/runner/testdata/protocol_previous.json"
    source = job(task="memory", age=20)
    source["run_end"] = next(record for record in json.loads(sample.read_text())["records"]
                             if record["kind"] == "run_end")
    source["run_id"] = source["run_end"]["run_id"]
    with pytest.raises(finalization.MemoryReviewNotReady, match="missing_last_user_message_at"):
        await finalization.generate_finalization(fixture_engine(memory=True), source)


@pytest.mark.asyncio
async def test_existing_memory_manager_stages_writes_and_queries_off_loop():
    event_thread = threading.get_ident()
    def list_page(*args, **kwargs):
        assert threading.get_ident() != event_thread
        return ([{"id": 10, "record_type": "memory", "scope": "user", "owner": "u", "content": "旧经验"}], 1)
    def call(name, args):
        return {"id": name, "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}
    responses = iter([
        {"role": "assistant", "tool_calls": [call("search_memory", {"scope": "user", "owner": "u"})]},
        {"role": "assistant", "tool_calls": [call("write_memory", {"scope": "user", "owner": "u", "action": "replace", "target_memory_id": 10, "content": "新经验"})]},
        {"role": "assistant", "tool_calls": [call("finish", {"reason": "done"})]},
    ])
    class LLM:
        async def complete(self, *args, **kwargs):
            assert threading.get_ident() == event_thread
            return next(responses)
    engine = fixture_engine(memory=True, llm=LLM())
    engine._memory_store.list_page = list_page
    result = await finalization.generate_finalization(engine, job(task="memory", age=20))
    assert result["records"] == []
    op = result["data"]["memory_operations"][0]
    assert op["action"] == "replace" and op["target_memory_id"] == 10
    assert op["source_session"] == "s" and op["content"] == "新经验"


@pytest.mark.asyncio
@pytest.mark.parametrize("same_response", [False, True])
async def test_memory_search_sees_earlier_staged_write(same_response):
    def call(name, args):
        return {"id": name, "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}
    write = call("write_memory", {"scope": "user", "owner": "u", "content": "初稿"})
    search = call("search_memory", {"scope": "user", "owner": "u", "query": "初稿"})
    first = [[write, search]] if same_response else [[write], [search]]
    responses = iter([
        *({"role": "assistant", "tool_calls": calls} for calls in first),
        {"role": "assistant", "tool_calls": [call("write_memory", {"scope": "user", "owner": "u", "action": "replace", "target_memory_id": -1, "content": "修订经验"})]},
        {"role": "assistant", "tool_calls": [call("finish", {"reason": "done"})]},
    ])
    class LLM:
        async def complete(self, *args, **kwargs):
            return next(responses)
    engine = fixture_engine(memory=True, llm=LLM())
    engine._memory_store.list_page = lambda *args, **kwargs: ([], 0)
    result = await finalization.generate_finalization(engine, job(task="memory", age=20))
    ops = result["data"]["memory_operations"]
    assert len(ops) == 2 and ops[1]["target_memory_id"] == -1
    assert ops[1]["content"] == "修订经验"
