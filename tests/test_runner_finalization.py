from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
import threading
from types import SimpleNamespace

import pytest

from blade_agent.server import runner_finalization as finalization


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
            "entries": [{"kind": "message", "id": "user", "message": {"role": "user", "content": "请详细分析这些经营数据并给出结论"}},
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
    assert result["records"][0]["data"]["assistant_entry_id"] == "assistant"
    assert result["records"][0]["data"]["console_cwd"] == "/work"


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
async def test_memory_search_sees_earlier_staged_write():
    def call(name, args):
        return {"id": name, "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}
    responses = iter([
        {"role": "assistant", "tool_calls": [call("write_memory", {"scope": "user", "owner": "u", "content": "初稿"})]},
        {"role": "assistant", "tool_calls": [call("search_memory", {"scope": "user", "owner": "u", "query": "初稿"})]},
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
