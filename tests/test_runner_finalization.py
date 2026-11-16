from __future__ import annotations

from datetime import datetime, timedelta, timezone
from functools import partial
import json
from pathlib import Path
import threading
from types import SimpleNamespace

import pytest

from blade_agent.server import runner_finalization as finalization
from blade_agent.host.agent_board.models import AgentBoardProject
from blade_agent.host.memory import should_start_memory_review


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_http")
@pytest.mark.parametrize("default_auth", ["current_user", "fixed_key"])
@pytest.mark.parametrize("session_auth", ["current_user", "fixed_key", "none"])
async def test_memory_finalization_keeps_session_model_and_identity(
    tmp_path, monkeypatch, default_auth, session_auth,
):
    from blade_agent.host import Engine
    from blade_agent.host.llm import EngineConfig
    from blade_agent.host.llm.client import OpenAICompatLLMClient, _validate_current_user_auth
    from tests._helpers.history import bind_offline_history

    default = EngineConfig(
        model="default", api_key="default-key" if default_auth == "fixed_key" else "",
        model_auth_mode=default_auth, base_url="https://default.example/v1",
    )
    selected = EngineConfig(
        model="selected", model_config_id="provider::selected",
        api_key="provider-key" if session_auth == "fixed_key" else "",
        model_auth_mode=session_auth, base_url="https://selected.example/v1",
    )
    engine = Engine(workspace_path=tmp_path / "workspace", config=default)
    engine.apply_model_configs((default, selected), default_model="default")
    bind_offline_history(engine.session_manager)
    engine._memory_store = SimpleNamespace()
    event_thread = threading.get_ident()
    owners = {}
    calls = []

    def resolve_pat(sid):
        assert threading.get_ident() != event_thread
        assert session_auth == "current_user"
        return f"pat-{owners[sid]}"

    async def complete(client, messages, *, config=None, **kwargs):
        profile = client._resolve_profile(config)
        _validate_current_user_auth(profile)
        calls.append(profile)
        return {"role": "assistant", "content": "[]"}

    engine.set_session_api_key_resolver(resolve_pat)
    monkeypatch.setattr(OpenAICompatLLMClient, "complete", complete)
    for owner in ("alice", "bob"):
        sid = engine.create_session("记忆验证", user_id=owner, model="provider::selected")
        owners[sid] = owner
        source = job(task="memory", age=20)
        source["session_id"] = sid
        # Both the manager and extraction paths use the shared session client.
        for service in (object(), None):
            engine._memory_service = service
            await finalization.generate_finalization(engine, source)
            profile = calls[-1]
            assert (profile.api_base, profile.model) == (selected.base_url, "selected")
            assert profile.model_auth_mode == session_auth
            assert profile.api_key == (f"pat-{owner}" if session_auth == "current_user" else selected.api_key)
            if session_auth == "current_user":
                assert profile.extra_headers["X-User-ID"] == owner
    assert len(calls) == 4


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
    from tests._helpers.history import without_timestamps

    assert without_timestamps(seen)[0]["content"] == "请详细分析这些经营数据并给出结论"
    assert "done=1" in seen[-1]["content"] and "failed=1" in seen[-1]["content"]
    assert result["data"]["title"] == "经营分析"
    assert result["data"]["user_entry_id"] == "user"
    assert result["records"][0]["data"]["assistant_entry_id"] == "assistant"
    assert result["records"][0]["data"]["console_cwd"] == "/work"


@pytest.mark.asyncio
@pytest.mark.parametrize("has_project", [False, True], ids=["without-project", "with-project"])
async def test_finalization_project_wire_matches_go_fixture(monkeypatch, has_project):
    from blade_agent.server import deps

    project = AgentBoardProject(
        id=42, user_id="u", name="", description="", workspace_path="/work",
        create_mode="blank", status="running", created_at="", updated_at="",
    )
    event_thread = threading.get_ident()

    def get_project(sid):
        assert sid == "s" and threading.get_ident() != event_thread
        return project if has_project else None

    monkeypatch.setattr(deps, "get_agent_board_store_optional", lambda: SimpleNamespace(get_by_session=get_project))

    async def followup(*args, **kwargs):
        assert kwargs.get("needs_project_title", False) is has_project
        return {"title": "会话标题", "project_title": "项目标题", "feedback_eligible": True}

    monkeypatch.setattr(finalization, "generate_conversation_followup", followup)
    engine = fixture_engine()
    engine.get_session("s").solution_id = "app-dev"
    source = job()
    source["entries"][1]["id"] = "r1-assistant"
    result = await finalization.generate_finalization(engine, source)
    fixture = Path(__file__).resolve().parents[1] / "ba/internal/runner/testdata/finalization_project.json"
    expected = json.loads(fixture.read_text())["with_project" if has_project else "without_project"]
    assert json.loads(json.dumps(result))["data"] == expected
    if has_project:
        assert type(result["data"]["project_id"]) is int
    else:
        assert "project_id" not in result["data"]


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
    run_end = {"kind": "run_end", "output": "", "run_id": "r1", "status": "completed",
               "timestamp": "2026-09-30T00:00:00.123456789Z", "turns_used": 0}
    ended_at = datetime.fromisoformat(run_end["timestamp"])
    source = job(task="memory")
    source["run_id"], source["run_end"] = run_end["run_id"], run_end
    source["entries"][0]["timestamp"] = (ended_at - timedelta(minutes=20)).isoformat()
    saved = json.dumps(source)
    monkeypatch.setattr(finalization, "should_start_memory_review", partial(
        should_start_memory_review, now=ended_at + timedelta(minutes=elapsed),
    ))
    class LLM:
        async def complete(self, *args, **kwargs):
            return {"role": "assistant", "content": "no memory needed"}

    for _ in range(2):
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
async def test_memory_policy_scans_large_history_off_event_loop(monkeypatch):
    event_thread = threading.get_ident()
    source = job(task="memory", age=20)
    source["run_start_log_seq"] = 1000
    source["entries"] = [
        {"kind": "message", "id": f"user-{i}", "log_seq": i,
         "message": {"role": "user", "content": "请记住这项偏好。" * 200}}
        for i in range(1000)
    ] + [{"kind": "message", "id": "latest", "log_seq": 1001,
          "message": {"role": "user", "content": "请继续详细分析本轮业务数据"}}]
    calls = []
    policy = finalization.should_start_memory_review
    explicit = finalization.has_explicit_memory_request

    def check_policy(pending):
        assert threading.get_ident() != event_thread
        assert len(pending["messages"]) == 1001
        assert pending["force_review"] is False
        calls.append("policy")
        return policy(pending)

    def check_explicit(messages):
        assert threading.get_ident() != event_thread
        assert len(messages) == 1
        calls.append("explicit")
        return explicit(messages)

    monkeypatch.setattr(finalization, "should_start_memory_review", check_policy)
    monkeypatch.setattr(finalization, "has_explicit_memory_request", check_explicit)

    class LLM:
        async def complete(self, *args, **kwargs):
            return {"role": "assistant", "content": "no memory needed"}

    result = await finalization.generate_finalization(fixture_engine(memory=True, llm=LLM()), source)
    assert result["data"]["memory_operations"] == []
    assert calls == ["explicit", "policy"]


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


def test_memory_eviction_score_fixture_matches_existing_policy(monkeypatch):
    from datetime import datetime
    from pathlib import Path
    from blade_agent.host.memory import store
    fixture = json.loads((Path(__file__).parents[1] / "ba/internal/runner/testdata/memory_eviction.json").read_text())
    now = datetime.fromisoformat(fixture["now"])

    class FixedDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            return now

    monkeypatch.setattr(store, "datetime", FixedDateTime)
    assert store.MemoryStore._EVICTION_LIMIT == fixture["limit"]
    for case in fixture["cases"]:
        assert store._score(case["hit_count"], case["last_hit_at"], case["created_at"]) == pytest.approx(case["score"])


@pytest.mark.asyncio
@pytest.mark.parametrize("managed", [True, False], ids=["manager", "extractor"])
async def test_memory_finalization_reuses_compaction_and_archive_projection(monkeypatch, managed):
    from copy import deepcopy

    source = job(task="memory", age=20)
    source["entries"] = [
        {"kind": "message", "id": "old-user",
         "message": {"role": "user", "content": "COMPACTED_RAW_HISTORY" * 10000}},
        {"kind": "message", "id": "old-answer",
         "message": {"role": "assistant", "content": "OLD_ANSWER"}},
        {"kind": "compaction", "id": "summary",
         "message": {"role": "user", "content": "保留的业务经验摘要"},
         "data": {"summary_range": {"start_entry_id": "old-user", "end_entry_id": "old-answer"}}},
        {"kind": "message", "id": "child", "loop_name": "child",
         "message": {"role": "assistant", "content": "CHILD_RAW_HISTORY"}},
        {"kind": "message", "id": "tool",
         "message": {"role": "tool", "tool_call_id": "read", "content": "ARCHIVED_RAW_RESULT" * 10000}},
        {"kind": "tool_result_archive", "data": {"archived_tool_calls": [
            {"entry_id": "tool", "replacement_content": "工具结果已归档"},
        ]}},
        {"kind": "message", "id": "latest-user",
         "message": {"role": "user", "content": "最新业务偏好", "_display_content": "请记住最新业务偏好"}},
    ]
    original = deepcopy(source)
    event_thread = threading.get_ident()
    project = finalization.ContextBuilder.build_llm_context_entries
    projections = []

    def checked_projection(builder, **kwargs):
        assert threading.get_ident() != event_thread
        projections.append(True)
        return project(builder, **kwargs)

    monkeypatch.setattr(finalization.ContextBuilder, "build_llm_context_entries", checked_projection)
    sent = []

    class LLM:
        async def complete(self, messages, **kwargs):
            sent.append(json.dumps(messages, ensure_ascii=False))
            return {"role": "assistant", "content": "[]"}

    engine = fixture_engine(memory=True, llm=LLM())
    if not managed:
        engine._memory_service = None
        engine._profile = SimpleNamespace(model="selected")
    result = await finalization.generate_finalization(engine, source)
    assert result["data"]["memory_operations"] == []
    assert len(sent) == len(projections) == 1
    assert "保留的业务经验摘要" in sent[0]
    assert "工具结果已归档" in sent[0]
    assert "请记住最新业务偏好" in sent[0]
    assert all(marker not in sent[0] for marker in (
        "COMPACTED_RAW_HISTORY", "OLD_ANSWER", "CHILD_RAW_HISTORY", "ARCHIVED_RAW_RESULT",
    ))
    assert len(sent[0]) < 5000
    assert source == original
