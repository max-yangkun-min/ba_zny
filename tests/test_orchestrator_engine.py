from __future__ import annotations

import asyncio
import base64
import json
import logging
import re
import shlex
import threading
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

import blade_agent.host._engine_helpers as helpers_module
import blade_agent.host.engine as engine_module
from blade_agent.core.protocols.execution import ExecuteResult
from blade_agent.core.runtime.types import (
    LLMRequestConfig,
)
from blade_agent.core.tracing import TracingLLMClient
from blade_agent.host.engine import Engine
from blade_agent.host.execution.local import LocalExecutionRuntime
from blade_agent.host.llm import EngineConfig
from blade_agent.host.memory import MemoryManagerResult
from blade_agent.host.orchestrator import (
    WorkspaceRuntimeContext,
)
from blade_agent.host.orchestrator.tool_registry_setup import build_mode_tool_registry
from blade_agent.host.sessions import TemplateId
from blade_agent.host.sessions.modes import EXECUTING_MODE
from blade_agent.host.skills import SkillRegistry
from blade_agent.host.user_profile import UserProfileProvider

from tests._helpers.engine import _StubLLM, _FileOnlyRuntime
from tests._helpers.history import bind_offline_history
from blade_agent.core.events import Event
from blade_agent.host.runner_port import RunResult, RunState, RunTicket
from unittest.mock import AsyncMock, Mock

from tests.test_memory_service import FakeMem0Client
from tests._helpers import make_skill_disk_path


class _RecordingEventHandler:
    def __init__(self):
        self.events: list[Event] = []

    def on_event(self, event):
        self.events.append(event)


class _RecordingTracingProvider:
    def __init__(self) -> None:
        self.chat_starts: list[dict[str, Any]] = []
        self.chat_ends: list[dict[str, Any]] = []
        self.flush_calls = 0
        # flush() 现在跑在后台线程里，测试需要等它真正执行完。
        self._flushed = threading.Event()

    def on_chat_start(self, **kwargs: Any) -> None:
        self.chat_starts.append(kwargs)

    def on_chat_end(self, **kwargs: Any) -> None:
        self.chat_ends.append(kwargs)

    def on_llm_request(self, **kwargs: Any) -> None:
        del kwargs

    def on_llm_response(self, **kwargs: Any) -> None:
        del kwargs

    def on_llm_error(self, **kwargs: Any) -> None:
        del kwargs

    def on_tool_start(self, **kwargs: Any) -> None:
        del kwargs

    def on_tool_end(self, **kwargs: Any) -> None:
        del kwargs

    def get_extra_headers(self, **kwargs: Any) -> dict[str, str]:
        del kwargs
        return {}

    def flush(self) -> None:
        self.flush_calls += 1
        self._flushed.set()

    def wait_for_flush(self, timeout: float = 5.0) -> bool:
        return self._flushed.wait(timeout)



@pytest.fixture(autouse=True)
def _offline_engine_history(monkeypatch, offline_model_metadata):
    """Keep model catalogs and history writes local; execution clients stay real."""
    original = Engine.__init__

    def initialize(engine, *args, **kwargs):
        original(engine, *args, **kwargs)
        bind_offline_history(engine.session_manager)

    monkeypatch.setattr(Engine, "__init__", initialize)


def _attach_runner(engine, *, result=None):
    result = result or RunResult(status="completed", finish_reason="stop", output="engine-output", model="chat-model")
    runner = SimpleNamespace(
        submit=AsyncMock(side_effect=lambda request, **kw: RunTicket(request.session_id, request.run_id or "test-run")),
        answer=AsyncMock(side_effect=lambda request, answer, **kw: RunTicket(request.session_id, request.run_id or "test-run")),
        observe_start=AsyncMock(return_value=RunState("s", "test-run", "running")),
        observe_end=AsyncMock(return_value=result),
        state=AsyncMock(return_value=RunState("s")),
        stop=AsyncMock(),
    )
    engine.set_runner(runner)
    engine.ensure_user_home_async = AsyncMock()
    return runner



def _new_engine(tmp_path, *, runtime=None, memory=False):
    return Engine(tmp_path / "skills", tmp_path / "workspace", EngineConfig(model="engine-model", model_auth_mode="none", supports_vision=False),
                  llm_client=_StubLLM(), execution_runtime=runtime,
                  memory_client=FakeMem0Client() if memory else None)


async def _child_spec(engine, session_id, monkeypatch, *, prompt="处理日志"):
    from blade_agent.server.routes import internal_runner
    monkeypatch.setattr(internal_runner, "_registry_token", AsyncMock(return_value=None))
    return await internal_runner.get_child_spec(
        internal_runner.ChildSpecLookup(session_id=session_id, user_id=engine.get_session(session_id).user_id,
                                       loop_name="agent:one", prompt=prompt), engine=engine,
    )


def _finalization_job(engine, session_id, *, model="engine-model", task=""):
    return {
        "session_id": session_id, "run_id": "r1", "branch_tip": "assistant", "task": task,
        "run_spec": {"cwd": "/work", "thinking_override": False, "reasoning_level_override": "off"},
        "run_end": {"status": "completed", "model": model, "timestamp": "2000-01-01T00:00:00+00:00", "plan_statuses": {"1": "done", "2": "pending"}},
        "entries": [
            {"id": "user", "kind": "message", "loop_name": "root", "message": {"role": "user", "content": "请详细分析这些经营数据并给出完整结论"}},
            {"id": "assistant", "parent_id": "user", "kind": "message", "loop_name": "root", "message": {"role": "assistant", "content": "assistant-output"}},
        ],
    }


class _CommandRuntime(_FileOnlyRuntime):
    async def run_command(self, *args: Any, **kwargs: Any) -> Any:
        raise AssertionError("resolver wiring test must not execute discovery")


class _BatchInstructionRuntime(_FileOnlyRuntime):
    def __init__(self, home: Path, workspace: Path) -> None:
        self.calls = 0
        self.home = home
        self.workspace = workspace
        self.workspace_content = "WORKSPACE BEFORE TOOL"

    async def run_command(
        self,
        command: str,
        *,
        cwd: str,
        timeout: float,
        **_kwargs: Any,
    ) -> ExecuteResult:
        self.calls += 1
        del cwd, timeout
        request = json.loads(base64.b64decode(shlex.split(command)[-1]))
        assert request["home_root"] == str(self.home)
        assert request["workspace_root"] == str(self.workspace)
        assert request["workspace_cwd"] == str(self.workspace)
        assert "AGENTS.md" in request["candidate_names"]
        home_path = self.home / ".agents" / "AGENTS.md"
        workspace_path = self.workspace / "AGENTS.md"
        rows = [
            {
                "discovered_path": str(home_path),
                "resolved_target": str(home_path),
                "agent_visible_path": f"{self.home}/.agents/AGENTS.md",
                "scope": "home",
                "adopted": True,
                "rejection_reason": None,
                "content": "RUNTIME HOME INSTRUCTION",
                "truncated": False,
            },
            {
                "discovered_path": str(workspace_path),
                "resolved_target": str(workspace_path),
                "agent_visible_path": str(workspace_path),
                "scope": "workspace",
                "adopted": True,
                "rejection_reason": None,
                "content": self.workspace_content,
                "truncated": False,
            },
        ]
        return ExecuteResult(
            output=json.dumps({"ok": True, "rows": rows, "errors": []}),
            exit_code=0,
        )


def _write_skill_doc(
    skills_dir: Path, dir_name: str | Path, title: str, description: str
) -> None:
    skill_dir = skills_dir / dir_name
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text(
        f"---\nname: {title}\ndescription: {description}\n---\nbody\n",
        encoding="utf-8",
    )


def test_with_parent_fork_tool_call_id_supports_raw_and_wrapped_entries() -> None:
    raw_entry = {"role": "assistant", "content": "完成"}
    wrapped_entry = {
        "kind": "message",
        "message": {"role": "assistant", "content": "完成"},
    }

    enriched_raw = helpers_module._with_parent_fork_tool_call_id(raw_entry, "fork-1")
    enriched_wrapped = helpers_module._with_parent_fork_tool_call_id(
        wrapped_entry, "fork-1"
    )

    assert enriched_raw["_parent_fork_tool_call_id"] == "fork-1"
    assert enriched_wrapped["message"]["_parent_fork_tool_call_id"] == "fork-1"
    assert "_parent_fork_tool_call_id" not in raw_entry
    assert "_parent_fork_tool_call_id" not in wrapped_entry["message"]


@pytest.mark.asyncio
async def test_engine_child_spec_uses_runtime_filtered_builtin_skills(monkeypatch, tmp_path):
    engine = _new_engine(tmp_path, runtime=_FileOnlyRuntime())
    sid = engine.create_session("intent", memory_enabled=False)
    monkeypatch.setattr(engine, "_prompt_builtin_skills_for_session", lambda sid: [])
    from blade_agent.host.orchestrator.runtime_services import RuntimeQueryServices
    original = RuntimeQueryServices._build_prompt
    captured = {}
    def build(service, **kwargs):
        captured.update(kwargs)
        return original(service, **kwargs)
    monkeypatch.setattr(RuntimeQueryServices, "_build_prompt", build)
    result = await _child_spec(engine, sid, monkeypatch)
    assert captured["builtin_skills"] == []
    assert captured["solution"].id == engine.get_session_solution(sid).id
    assert "你是一个子智能体" in result["system_prompt"]


@pytest.mark.asyncio
async def test_root_and_fork_share_direct_instruction_runtime_resolver(monkeypatch, tmp_path):
    runtime = _CommandRuntime()
    engine = _new_engine(tmp_path, runtime=runtime)
    sid = engine.create_session("intent", memory_enabled=False)
    root_resolver = engine.runtime_services._instruction_runtime_resolver
    assert root_resolver(sid) is runtime
    seen = []
    original = engine._instruction_runtime_for_session
    monkeypatch.setattr(engine, "_instruction_runtime_for_session", lambda sid: seen.append(original(sid)) or original(sid))
    await _child_spec(engine, sid, monkeypatch)
    assert seen and all(item is runtime for item in seen)


@pytest.mark.asyncio
async def test_batch_runtime_instructions_reach_root_snapshot_and_child(monkeypatch, tmp_path):
    from blade_agent.server.routes import internal_runner
    from blade_agent.server import deps
    home, workspace = tmp_path / "runtime-home", tmp_path / "runtime-workspace"
    home.mkdir()
    workspace.mkdir()
    runtime = _BatchInstructionRuntime(home, workspace)
    engine = _new_engine(tmp_path, runtime=runtime)
    sid = engine.create_session("intent", memory_enabled=False)
    engine.session_manager.update_workspace_path(sid, str(workspace))
    context = WorkspaceRuntimeContext(host_path=workspace, tool_cwd=str(workspace), lease_binding="native:test",
                                      validate_host_path=False, runtime_home=str(home), path_namespace="native")
    monkeypatch.setattr(engine, "_workspace_context_for_session", lambda sid: context)
    monkeypatch.setattr(internal_runner, "_registry_token", AsyncMock(return_value=None))
    monkeypatch.setattr(deps, "get_session_runtime_index", lambda: SimpleNamespace(get=lambda sid: None))
    request = internal_runner.RunLookup(session_id=sid, user_id=engine.get_session(sid).user_id,
                                       input=internal_runner.ChatInput(message="update instructions"))
    root = await internal_runner.load_context_atoms(request, engine=engine)
    frozen = json.dumps(root, ensure_ascii=False)
    assert "RUNTIME HOME INSTRUCTION" in frozen
    assert "WORKSPACE BEFORE TOOL" in frozen
    assert runtime.calls == 1
    runtime.workspace_content = "WORKSPACE AFTER TOOL"
    child = await _child_spec(engine, sid, monkeypatch)
    child_context = json.dumps(child["context_messages"], ensure_ascii=False)
    assert "RUNTIME HOME INSTRUCTION" in child_context
    assert "WORKSPACE AFTER TOOL" in child_context and "WORKSPACE BEFORE TOOL" not in child_context
    assert runtime.calls == 2
    assert json.dumps(root, ensure_ascii=False) == frozen
    # Same-run retry/freeze execution is exercised by Go
    # TestS1CompactionReusesFrozenOnceContext and TestS1FrozenContextKeepsToolChain.


@pytest.mark.asyncio
async def test_engine_assembles_services_and_delegates_chat(tmp_path):
    engine = _new_engine(tmp_path, memory=True)
    session_id = engine.create_session("intent")
    runner = _attach_runner(engine)
    result = await engine.chat(session_id, "hello", model_override="chat-model")
    request = runner.submit.await_args.args[0]
    assert request.session_id == session_id and request.input["message"] == "hello"
    assert request.input["model_override"] == "chat-model"
    runner.observe_end.assert_awaited_once_with(RunTicket(session_id, "test-run"), timeout=None)
    assert result.output == "engine-output" and result.model == "chat-model"
    assert set(engine.tool_registry.provider_names()) == {"builtin", "bash", "file_ops", "fork", "skill", "workflow", "workspace"}


@pytest.mark.asyncio
async def test_engine_chat_falls_back_from_unavailable_session_model(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="default-model"),
        llm_client=_StubLLM(),
        memory_client=FakeMem0Client(),
    )
    resolved: list[tuple[str, str | None]] = []

    def resolve_session_model(model: str, user_id: str | None) -> str:
        resolved.append((model, user_id))
        return "default-model"

    engine.set_session_model_resolver(resolve_session_model)
    session_id = engine.create_session(
        "intent",
        user_id="user-1",
        model="localds/deepseek-v4-flash-0731",
    )
    runner = _attach_runner(engine)
    handler = _RecordingEventHandler()

    await engine.chat(session_id, "hello", event_handler=handler)

    assert resolved == [("localds/deepseek-v4-flash-0731", "user-1")]
    assert runner.submit.await_args.args[0].input["model_override"] == "default-model"
    assert engine.get_session(session_id).model == "default-model"
    updated = next(event for event in handler.events if event.type == "session:updated")
    assert updated.payload["model"] == "default-model"


@pytest.mark.asyncio
async def test_general_chat_child_spec_inherits_solution_and_background_tools(monkeypatch, tmp_path):
    engine = _new_engine(tmp_path)
    sid = engine.create_session("验证 Solution 子智能体", user_id="user-1", memory_enabled=False)
    assert engine.get_session(sid).solution_id == "general_chat"
    root = build_mode_tool_registry(engine.tool_registry, EXECUTING_MODE.tool_filter)
    assert {"fork:Agent", "bash:BgBash"} <= {tool.name for tool in root.list_tools()}
    child = await _child_spec(engine, sid, monkeypatch)
    assert "BgBash" in child["tool_names"]
    assert "Agent" not in child["tool_names"]
    assert not any(name.startswith(("fork:", "workflow:")) for name in child["tool_names"].values())


def test_engine_wraps_llm_with_tracing_client_when_provider_available(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    tracing_provider = _RecordingTracingProvider()
    monkeypatch.setattr(
        engine_module, "create_tracing_provider", lambda: tracing_provider
    )

    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        memory_client=FakeMem0Client(),
    )

    assert isinstance(engine._llm, TracingLLMClient)
    assert engine._tracing_provider is tracing_provider
    assert engine.runtime_services._llm is engine._llm
    assert engine._tracing_provider is tracing_provider


def test_engine_plan_trackers_are_scoped_per_session(tmp_path: Path) -> None:
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )
    session_id_1 = engine.create_session("intent-1")
    session_id_2 = engine.create_session("intent-2")
    tracker_1 = object()
    tracker_2 = object()

    engine.set_plan_tracker(session_id_1, tracker_1)
    engine.set_plan_tracker(session_id_2, tracker_2)

    assert engine._get_plan_tracker(session_id_1) is tracker_1
    assert engine._get_plan_tracker(session_id_2) is tracker_2

    engine.set_plan_tracker(session_id_1, None)

    assert engine._get_plan_tracker(session_id_1) is None
    assert engine._get_plan_tracker(session_id_2) is tracker_2


@pytest.mark.asyncio
async def test_child_spec_builds_profile_context_once_off_thread(monkeypatch, tmp_path):
    engine = _new_engine(tmp_path, runtime=_FileOnlyRuntime())
    sid = engine.create_session("intent", user_id="user-1", memory_enabled=False)
    loop_thread = threading.get_ident()
    reads, builds = [], []
    def profile(user_id):
        assert user_id == "user-1"
        reads.append(threading.get_ident())
        return {"coding_experience": "我不写代码"}
    engine._user_profile_provider = UserProfileProvider(profile, ttl_seconds=0)
    original = engine._prompt_builder.build_prompt
    def build(**kwargs):
        builds.append(threading.get_ident())
        assert kwargs["is_child_agent"] is True
        return original(**kwargs)
    monkeypatch.setattr(engine._prompt_builder, "build_prompt", build)
    child = await _child_spec(engine, sid, monkeypatch)
    assert "你是一个子智能体" in child["system_prompt"]
    assert "禁止派生子智能体" in child["system_prompt"]
    context = json.dumps(child["context_messages"], ensure_ascii=False)
    assert "我不写代码" in context and "我不写代码" not in child["system_prompt"]
    assert len(reads) == len(builds) == 1
    assert all(thread != loop_thread for thread in [*reads, *builds])
    assert child["context_records"]
    # Child max-turn/summary and pause pairing execute under the Go owner:
    # TestChildMaxTurnsSummaryIsPersistedAndReturnedToParent, TestChildPauseRestoresFromHistory.


@pytest.mark.asyncio
async def test_engine_preserves_runner_child_pause_result(tmp_path):
    engine = _new_engine(tmp_path)
    sid = engine.create_session("intent")
    paused = RunResult(status="paused", finish_reason="paused", turns_used=1,
                       pause_tool={"name": "builtin:AskUserQuestion", "tool_call_id": "ask-child-1",
                                   "arguments": {"questions": [{"question": "订单编号是什么？"}]}})
    _attach_runner(engine, result=paused)
    result = await engine.chat(sid, "处理日志")
    assert result is paused
    assert result.pause_tool["tool_call_id"] == "ask-child-1"
    assert engine.session_manager.history_store(sid).entries() == []
    # TestChildPauseRestoresFromHistory asserts actual child_pause and parent pairing.


@pytest.mark.asyncio
async def test_engine_routes_askuser_answer_to_runner_answer_before_observation(tmp_path):
    engine = _new_engine(tmp_path)
    session_id = engine.create_session("intent")
    runner = _attach_runner(engine)
    answer = {"tool_call_id": "ask-1", "answer": "yes"}
    await engine.chat(session_id, "hello", askuser_answer=answer)
    runner.submit.assert_not_awaited()
    assert runner.answer.await_args.args[1] == answer
    runner.observe_end.assert_awaited_once_with(RunTicket(session_id, "test-run"), timeout=None)
    # R1 writes the answer under the holder before resume. The facade must not
    # independently append a second answer or reload Context.
    assert engine.session_manager.history_store(session_id).entries() == []


@pytest.mark.asyncio
async def test_runner_finalization_stages_followup_and_memory_with_source_context(monkeypatch, tmp_path):
    from blade_agent.server import runner_finalization as finalization
    engine = _new_engine(tmp_path, memory=True)
    sid = engine.create_session("")
    source = _finalization_job(engine, sid)
    captured = {}
    async def followup(llm, conversation, **kwargs):
        captured.update(kwargs)
        captured["conversation"] = conversation
        return {"title": "生成标题", "recaption": "本轮工作已经完成", "suggestions": ["继续验证"],
                "final_artifacts": [{"kind": "file", "target": "报告.md", "label": "分析报告"}],
                "feedback_eligible": True}
    async def memory_run(self, context):
        captured["memory_config"] = self._config
        captured["memory_context"] = context
        return MemoryManagerResult(actions=[{"tool": "finish"}], finish_reason="done", tool_calls=1)
    monkeypatch.setattr(finalization, "generate_conversation_followup", followup)
    monkeypatch.setattr(finalization.MemoryManagerAgent, "run", memory_run)
    generated = await finalization.generate_finalization(engine, source)
    assert generated["next_task"] == "memory"
    assert captured["needs_title"] is True
    assert captured["llm_config"].model == "engine-model"
    assert captured["conversation"][-1]["content"] == "<plan-status>当前计划步骤状态仅用于结果资格判断：pending=1, done=1</plan-status>"
    data = generated["records"][0]["data"]
    assert data["recaption"] == "本轮工作已经完成"
    assert data["final_artifacts"] == [{"kind": "file", "target": "报告.md", "label": "分析报告"}]
    assert data["auto_title_generated"] and data["feedback_eligible"]
    assert data["feedback_scope"] == "latest_result"
    assert engine.get_session(sid).intent == ""
    assert engine.session_manager.history_store(sid).entries() == []
    source["task"] = "memory"
    generated_memory = await finalization.generate_finalization(engine, source)
    assert generated_memory["data"]["memory_operations"] == []
    assert captured["memory_context"].session_id == sid
    assert captured["memory_context"].user_id == "-1"
    assert captured["memory_context"].biz_role_owner is None
    assert captured["memory_context"].skill_names == ()
    assert captured["memory_config"].extra_headers["X-Session-ID"] == sid


@pytest.mark.asyncio
async def test_manual_title_during_followup_is_not_overwritten_by_generation(monkeypatch, tmp_path):
    from blade_agent.server import runner_finalization as finalization
    engine = _new_engine(tmp_path)
    sid = engine.create_session("")
    started, release = asyncio.Event(), asyncio.Event()
    async def followup(*args, **kwargs):
        started.set()
        await release.wait()
        return {"title": "不应写入的标题", "recaption": "本轮已经完成"}
    monkeypatch.setattr(finalization, "generate_conversation_followup", followup)
    task = asyncio.create_task(finalization.generate_finalization(engine, _finalization_job(engine, sid)))
    await asyncio.wait_for(started.wait(), 1)
    engine.rename_session(sid, "手动标题")
    release.set()
    result = await task
    assert result["data"]["title"] == "不应写入的标题"
    assert engine.get_session(sid).intent == "手动标题"
    # The Go finalizer's CAS checks the manual title again at commit time.


@pytest.mark.asyncio
async def test_followup_keeps_internal_wakeups_and_cross_branch_title_lock(monkeypatch, tmp_path):
    from blade_agent.server import runner_finalization as finalization
    engine = _new_engine(tmp_path)
    sid = engine.create_session("")
    source = _finalization_job(engine, sid)
    source["run_spec"]["start_reason"] = "background-completion"
    source["entries"].extend([
        {"id": "internal", "kind": "message", "message": {"role": "user", "content": "<system-notification>后台完成</system-notification>"}},
        {"id": "after", "kind": "message", "message": {"role": "assistant", "content": "完成"}},
        {"kind": "post_chat_followup", "data": {"auto_title_generated": True}, "assistant_entry_id": "old-branch"},
    ])
    async def followup(*args, **kwargs):
        assert kwargs["needs_title"] is False
        return {"recaption": "已经完成", "suggestions": ["继续一"]}
    monkeypatch.setattr(finalization, "generate_conversation_followup", followup)
    result = await finalization.generate_finalization(engine, source)
    assert result["records"][0]["data"]["recaption"] == "已经完成"
    assert "title" not in result["data"]
    assert result["data"]["user_entry_id"] == "user"
    assert result["data"]["assistant_entry_id"] == "after"
    # Go Consumer excludes headless RunSpec before creating this job.


def test_internal_user_message_detection() -> None:
    assert helpers_module._is_internal_user_message(
        {
            "role": "user",
            "content": "<system-reminder>internal only</system-reminder>",
        }
    )
    assert helpers_module._is_internal_user_message(
        {
            "role": "user",
            "content": "<system-notification>background done</system-notification>",
        }
    )
    assert not helpers_module._is_internal_user_message(
        {"role": "user", "content": "real task"}
    )
    assert helpers_module._latest_root_exchange_ids(
        [
            {
                "id": "u1",
                "kind": "message",
                "loop_name": "root",
                "message": {"role": "user", "content": "real task"},
            },
            {
                "id": "a1",
                "kind": "message",
                "loop_name": "root",
                "message": {"role": "assistant", "content": "done"},
            },
            {
                "id": "internal",
                "kind": "message",
                "loop_name": "root",
                "message": {
                    "role": "user",
                    "content": "<system-notification>background</system-notification>",
                },
            },
            {
                "id": "a2",
                "kind": "message",
                "loop_name": "root",
                "message": {"role": "assistant", "content": "background result"},
            },
        ]
    ) == ("u1", "a2")


@pytest.mark.asyncio
async def test_followup_reuses_completed_turn_llm_config(monkeypatch, tmp_path):
    from blade_agent.server import runner_finalization as finalization
    engine = _new_engine(tmp_path)
    engine.apply_model_configs([EngineConfig(model="engine-model"), EngineConfig(model="turn-model")], default_model="engine-model")
    sid = engine.create_session("")
    async def followup(llm, *args, **kwargs):
        config = kwargs["llm_config"]
        assert config.model == "turn-model"
        assert config.enable_thinking is False
        assert config.reasoning_level == "off"
        return {"title": "会话模型标题"}
    monkeypatch.setattr(finalization, "generate_conversation_followup", followup)
    result = await finalization.generate_finalization(engine, _finalization_job(engine, sid, model="turn-model"))
    assert result["data"]["title"] == "会话模型标题"
    assert engine.get_session(sid).intent == ""


@pytest.mark.asyncio
async def test_followup_reuses_llm_config_and_structured_tool() -> None:
    captured: dict[str, Any] = {}

    class RecordingLLM:
        async def complete(self, messages, *, config=None, **kwargs):
            captured["messages"] = messages
            captured["tools"] = kwargs["tools"]
            captured["config"] = config
            return {
                "role": "assistant",
                "content": "ignored",
                "tool_calls": [
                    {
                        "function": {
                            "name": "submit_conversation_followup",
                            "arguments": json.dumps(
                                {
                                    "title": "Paseo 项目开发",
                                    "recaption": "项目已经开发完成",
                                    "suggestions": ["继续验证", "查看代码", "准备发布"],
                                },
                                ensure_ascii=False,
                            ),
                        }
                    }
                ],
            }

    result = await helpers_module.generate_conversation_followup(
        RecordingLLM(),
        [
            {"role": "user", "content": "开发项目"},
            {"role": "assistant", "content": "已经完成"},
        ],
        needs_title=True,
        llm_config=LLMRequestConfig(
            model="turn-model",
            enable_thinking=False,
        ),
    )

    assert result["title"] == "Paseo 项目开发"
    assert result["recaption"] == "项目已经开发完成"
    assert result["suggestions"] == ["继续验证", "查看代码", "准备发布"]
    assert captured["messages"][-1]["role"] == "user"
    assert captured["tools"][0]["function"]["name"] == "submit_conversation_followup"
    assert captured["config"].model == "turn-model"
    assert captured["config"].enable_thinking is False


def test_final_artifacts_keep_absolute_paths_and_drop_unopenable_targets() -> None:
    artifacts = helpers_module.normalize_final_artifacts(
        [
            # 项目会话、用户切过的目录、daemon 选的目录都不在默认工作区下，
            # 绝对路径必须留着交给前端，按默认前缀判越界会让卡片静默消失。
            {"target": "/root/年度经营/报告.md", "label": " 年度  报告 "},
            {"target": "./看板.html", "label": "看板"},
            {"target": "https://demo.example.com/app", "label": "在线演示"},
            # 以下都渲染不出来：越界、空 target、重复项
            {"target": "../别的会话/x.md", "label": "越界"},
            {"target": "  ", "label": "空"},
            {"target": "./看板.html", "label": "重复"},
        ]
    )

    assert artifacts == [
        {"kind": "file", "target": "/root/年度经营/报告.md", "label": "年度 报告"},
        {"kind": "file", "target": "看板.html", "label": "看板"},
        {"kind": "link", "target": "https://demo.example.com/app", "label": "在线演示"},
    ]


def test_final_artifacts_keep_more_than_three_and_cap_at_twenty() -> None:
    artifacts = helpers_module.normalize_final_artifacts(
        [{"target": f"f{index}.md", "label": str(index)} for index in range(24)]
    )

    assert [item["target"] for item in artifacts] == [f"f{index}.md" for index in range(20)]


@pytest.mark.asyncio
async def test_followup_missing_tool_is_ignored_without_title_fallback(
    caplog: pytest.LogCaptureFixture,
) -> None:
    class EmptyLLM:
        async def complete(self, *args, **kwargs):
            return {"role": "assistant", "content": ""}

    with caplog.at_level(logging.WARNING, logger="blade_agent.host._engine_helpers"):
        result = await helpers_module.generate_conversation_followup(
            EmptyLLM(),
            [{"role": "user", "content": "请生成一份季度经营分析报告"}],
            needs_title=True,
            llm_config=LLMRequestConfig(model="empty-model"),
            trace_context={
                "X-Trace-Session-Id": "session-title-empty",
                "X-Trace-Chat-Run-Id": "title-run",
            },
        )

    assert result == {}
    assert "conversation follow-up returned no usable payload" in caplog.text
    assert "session-title-empty" in caplog.text
    assert "empty-model" in caplog.text


@pytest.mark.asyncio
async def test_followup_failure_is_isolated(
    caplog: pytest.LogCaptureFixture,
) -> None:
    class FailingLLM:
        async def complete(self, *args, **kwargs):
            raise TimeoutError("title request timed out")

    with caplog.at_level(logging.WARNING, logger="blade_agent.host._engine_helpers"):
        result = await helpers_module.generate_conversation_followup(
            FailingLLM(),
            [{"role": "user", "content": "请生成一份季度经营分析报告"}],
            needs_title=True,
            llm_config=LLMRequestConfig(model="slow-model"),
            trace_context={
                "X-Trace-Session-Id": "session-title-timeout",
                "X-Trace-Chat-Run-Id": "title-run",
            },
        )

    assert result == {}
    assert "conversation follow-up request failed" in caplog.text
    assert "session-title-timeout" in caplog.text
    assert "slow-model" in caplog.text


@pytest.mark.asyncio
async def test_generate_early_session_title_sets_intent_and_locks(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    captured: dict[str, Any] = {}

    async def fake_title_from_message(
        llm: Any,
        user_text: str,
        *,
        llm_config: LLMRequestConfig,
        trace_context: dict[str, str] | None = None,
    ) -> str | None:
        captured["user_text"] = user_text
        return "写一份季度报告"

    monkeypatch.setattr(
        engine_module, "generate_session_title_from_message", fake_title_from_message
    )

    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )
    session_id = engine.create_session("")

    title = await engine.generate_early_session_title(session_id, "帮我写一份季度报告")

    assert title == "写一份季度报告"
    assert captured["user_text"] == "帮我写一份季度报告"
    assert engine.get_session(session_id).intent == "写一份季度报告"
    projected_history = engine.get_messages(session_id)
    assert projected_history[-1]["kind"] == "post_chat_followup"
    assert projected_history[-1]["data"]["auto_title_generated"] is True


@pytest.mark.asyncio
async def test_generate_early_session_title_skips_when_intent_present(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    calls: list[str] = []

    async def fake_title_from_message(*args: Any, **kwargs: Any) -> str | None:
        calls.append("called")
        return "不应该被用到的标题"

    monkeypatch.setattr(
        engine_module, "generate_session_title_from_message", fake_title_from_message
    )

    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )
    session_id = engine.create_session("已经有标题了")

    title = await engine.generate_early_session_title(session_id, "帮我写一份季度报告")

    assert title is None
    assert calls == []
    assert engine.get_session(session_id).intent == "已经有标题了"


@pytest.mark.asyncio
async def test_generate_early_session_title_dedupes_concurrent_calls(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """同一 session 的第一轮标题请求还没返回时，第二条消息触发的调用必须
    直接跳过，不能再打一次 LLM——否则两次请求竞态，后一条追问可能先回来
    永久命名会话（见 PR #1772 review 意见）。"""
    call_count = 0
    entered = asyncio.Event()
    release = asyncio.Event()

    async def fake_title_from_message(
        llm: Any,
        user_text: str,
        *,
        llm_config: LLMRequestConfig,
        trace_context: dict[str, str] | None = None,
    ) -> str | None:
        nonlocal call_count
        call_count += 1
        entered.set()
        await release.wait()
        return "写一份季度报告"

    monkeypatch.setattr(
        engine_module, "generate_session_title_from_message", fake_title_from_message
    )

    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )
    session_id = engine.create_session("")

    first_task = asyncio.create_task(
        engine.generate_early_session_title(session_id, "帮我写一份季度报告")
    )
    await entered.wait()  # 确保第一个任务已经真正开始，_pending_early_titles 已登记

    second_result = await engine.generate_early_session_title(session_id, "再帮我看看别的")
    assert second_result is None
    assert call_count == 1

    release.set()
    first_result = await first_task
    assert first_result == "写一份季度报告"
    assert engine.get_session(session_id).intent == "写一份季度报告"


@pytest.mark.asyncio
async def test_generate_early_session_title_reserves_before_first_await(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """占位（登记到 _pending_early_titles）必须发生在第一个 await
    （history_store 加载，经 asyncio.to_thread 跑在线程池里）之前。如果
    占位挪到那个 await 之后，两个几乎同时发起的调用会都先通过"不在集合
    里"的检查、再各自去占位，去重形同虚设（见 PR #1773 review 意见）。

    用 threading.Event 卡住 history_store 的线程池执行：第一个调用真正
    进入线程池、还没来得及占位（如果 bug 重现）或者已经占位（如果修复
    正确）时，发起第二个调用——第二个调用必须在完全不触碰 history_store
    的情况下就被直接挡掉，这样才说明占位确实先于那次 await 完成。

    （之前用 asyncio.gather 同时发起两个调用、不做任何人为等待的写法，
    在这台机器上因为 history_store 本身跑得太快，即使代码有 bug 也几乎
    观察不到竞态——两个版本都会"碰巧"通过，不是可靠的回归测试。）"""
    history_store_call_count = 0
    proceed = threading.Event()

    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )
    session_id = engine.create_session("")
    real_history_store = engine._session_manager.history_store

    def slow_history_store(sid: str):
        nonlocal history_store_call_count
        history_store_call_count += 1
        proceed.wait()
        return real_history_store(sid)

    monkeypatch.setattr(engine._session_manager, "history_store", slow_history_store)

    call_count = 0

    async def fake_title_from_message(*args: Any, **kwargs: Any) -> str | None:
        nonlocal call_count
        call_count += 1
        return "写一份季度报告"

    monkeypatch.setattr(
        engine_module, "generate_session_title_from_message", fake_title_from_message
    )

    first_task = asyncio.create_task(
        engine.generate_early_session_title(session_id, "帮我写一份季度报告")
    )
    for _ in range(1000):
        if history_store_call_count >= 1:
            break
        await asyncio.sleep(0)
    else:
        raise AssertionError("第一个任务没有真正进入 history_store 线程池调用")

    # 第一个任务此刻卡在线程池里等 proceed；如果占位确实先于这次 await
    # 完成，第二个调用必须在同步阶段就被拦截，根本不会碰 history_store。
    # 用 wait_for 兜底：如果占位失效（bug 重现），第二个调用会同样卡进
    # slow_history_store 等 proceed，不加超时会让这条测试无限挂起而不是
    # 给出清晰的失败信息。
    second_task = asyncio.create_task(
        engine.generate_early_session_title(session_id, "再帮我看看别的")
    )
    try:
        second_result = await asyncio.wait_for(second_task, timeout=2.0)
    except TimeoutError:
        proceed.set()  # 释放线程池，避免 worker 线程悬挂
        pytest.fail(
            "第二次调用 2 秒内没有返回——它也进入了 history_store 的线程池调用，"
            "被同一个 proceed 卡住了，说明占位没有在第一次 await 之前生效"
        )

    assert second_result is None
    assert history_store_call_count == 1
    assert call_count == 0  # 第二个调用没有走到 LLM 那一步

    proceed.set()
    first_result = await first_task
    assert first_result == "写一份季度报告"
    assert call_count == 1


@pytest.mark.asyncio
async def test_generate_early_session_title_attaches_trace_context_when_missing(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """不传 trace_context 时也要能被 PayloadLoggingLLMClient 抓到（至少带
    session_id），否则这些 LLM 请求完全不出现在会话调试日志里
    （见 PR #1772 review 意见）。"""
    captured: dict[str, Any] = {}

    async def fake_title_from_message(
        llm: Any,
        user_text: str,
        *,
        llm_config: LLMRequestConfig,
        trace_context: dict[str, str] | None = None,
    ) -> str | None:
        captured["trace_context"] = trace_context
        return "写一份季度报告"

    monkeypatch.setattr(
        engine_module, "generate_session_title_from_message", fake_title_from_message
    )

    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )
    session_id = engine.create_session("")

    await engine.generate_early_session_title(session_id, "帮我写一份季度报告")

    trace_context = captured["trace_context"]
    assert trace_context is not None
    assert trace_context[engine_module.TRACE_SESSION_ID_HEADER] == session_id
    assert trace_context[engine_module.TRACE_CHAT_RUN_ID_HEADER]
    assert trace_context[engine_module.TRACE_SOURCE_HEADER] == "ui"


@pytest.mark.asyncio
async def test_generate_early_session_title_synthesized_trace_context_carries_source(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """headless SDK 聊天没有普通 trace_context，engine 合成的最小 trace
    context 必须带上调用方传入的真实来源，不能都默认成 "ui"——否则每个
    SDK 早期标题请求在按来源过滤的日志/评估里都会被错误分类
    （见 PR #1772 review 意见）。"""
    captured: dict[str, Any] = {}

    async def fake_title_from_message(
        llm: Any,
        user_text: str,
        *,
        llm_config: LLMRequestConfig,
        trace_context: dict[str, str] | None = None,
    ) -> str | None:
        captured["trace_context"] = trace_context
        return "写一份季度报告"

    monkeypatch.setattr(
        engine_module, "generate_session_title_from_message", fake_title_from_message
    )

    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )
    session_id = engine.create_session("")

    await engine.generate_early_session_title(
        session_id, "帮我写一份季度报告", source="sdk"
    )

    assert captured["trace_context"][engine_module.TRACE_SOURCE_HEADER] == "sdk"


@pytest.mark.asyncio
async def test_generate_early_session_title_skips_when_locked(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    calls: list[str] = []

    async def fake_title_from_message(*args: Any, **kwargs: Any) -> str | None:
        calls.append("called")
        return "不应该被用到的标题"

    monkeypatch.setattr(
        engine_module, "generate_session_title_from_message", fake_title_from_message
    )

    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )
    session_id = engine.create_session("")
    # 模拟"之前已经自动生成过一次标题、后来被用户手动清空"：清空 intent 但
    # 保留 auto_title_generated 锁标记，尊重用户"不要再自动改标题"的意图。
    engine._session_manager.index.set_intent(session_id, "")
    history_store = engine._session_manager.history_store(session_id)
    history_store.append_annotation(
        {
            "kind": "post_chat_followup",
            "loop_name": "root",
            "data": {"auto_title_generated": True},
        }
    )

    title = await engine.generate_early_session_title(session_id, "帮我写一份季度报告")

    assert title is None
    assert calls == []
    assert engine.get_session(session_id).intent == ""


@pytest.mark.asyncio
async def test_finalization_reuses_successful_early_title(monkeypatch, tmp_path):
    from blade_agent.server import runner_finalization as finalization
    engine = _new_engine(tmp_path)
    sid = engine.create_session('早期标题已写入')
    async def followup(*args, **kwargs):
        assert kwargs["needs_title"] is False
        return {"title": "兜底生成的标题", "recaption": "本轮已经完成"}
    monkeypatch.setattr(finalization, "generate_conversation_followup", followup)
    result = await finalization.generate_finalization(engine, _finalization_job(engine, sid))
    assert ("title" in result["data"]) is False
    assert engine.get_session(sid).intent == '早期标题已写入'


@pytest.mark.asyncio
async def test_finalization_falls_back_when_early_title_failed(monkeypatch, tmp_path):
    from blade_agent.server import runner_finalization as finalization
    engine = _new_engine(tmp_path)
    sid = engine.create_session('')
    async def followup(*args, **kwargs):
        assert kwargs["needs_title"] is True
        return {"title": "兜底生成的标题", "recaption": "本轮已经完成"}
    monkeypatch.setattr(finalization, "generate_conversation_followup", followup)
    result = await finalization.generate_finalization(engine, _finalization_job(engine, sid))
    assert ("title" in result["data"]) is True
    assert engine.get_session(sid).intent == ''


@pytest.mark.asyncio
async def test_generate_session_title_from_message_parses_tool_call() -> None:
    captured: dict[str, Any] = {}

    class RecordingLLM:
        async def complete(self, messages, *, config=None, **kwargs):
            captured["messages"] = messages
            captured["tools"] = kwargs["tools"]
            return {
                "role": "assistant",
                "content": "ignored",
                "tool_calls": [
                    {
                        "function": {
                            "name": "submit_session_title",
                            "arguments": json.dumps({"title": "写一份季度报告  "}),
                        }
                    }
                ],
            }

    title = await helpers_module.generate_session_title_from_message(
        RecordingLLM(),
        "帮我写一份季度报告",
        llm_config=LLMRequestConfig(model="turn-model"),
    )

    assert title == "写一份季度报告"
    assert captured["messages"][0] == {"role": "user", "content": "帮我写一份季度报告"}
    assert captured["tools"][0]["function"]["name"] == "submit_session_title"
    assert "maxLength" not in captured["tools"][0]["function"]["parameters"]["properties"]["title"]


@pytest.mark.asyncio
async def test_generate_session_title_from_message_truncates_by_word_not_character() -> None:
    """长度限制按词数截断，不按字符数——英文短语不能被字符数上限拦腰截断。"""

    class RecordingLLM:
        async def complete(self, messages, *, config=None, **kwargs):
            del messages, config, kwargs
            long_title = " ".join(f"word{i}" for i in range(20))
            return {
                "role": "assistant",
                "content": "ignored",
                "tool_calls": [
                    {
                        "function": {
                            "name": "submit_session_title",
                            "arguments": json.dumps({"title": long_title}),
                        }
                    }
                ],
            }

    title = await helpers_module.generate_session_title_from_message(
        RecordingLLM(),
        "please explain this in detail",
        llm_config=LLMRequestConfig(model="turn-model"),
    )

    assert title == " ".join(f"word{i}" for i in range(10))


@pytest.mark.asyncio
async def test_generate_session_title_from_message_bounds_unspaced_text() -> None:
    """无空格文本（连续中文长句、异常长 token）不受词数限制约束，
    需要额外的字符数兜底防止存储膨胀（见 PR #1772 review 意见）。"""

    class RecordingLLM:
        async def complete(self, messages, *, config=None, **kwargs):
            del messages, config, kwargs
            long_title = "帮" * 200  # 没有空格，split() 视为一个词，[:10] 不截断
            return {
                "role": "assistant",
                "content": "ignored",
                "tool_calls": [
                    {
                        "function": {
                            "name": "submit_session_title",
                            "arguments": json.dumps({"title": long_title}),
                        }
                    }
                ],
            }

    title = await helpers_module.generate_session_title_from_message(
        RecordingLLM(),
        "帮我写一份报告",
        llm_config=LLMRequestConfig(model="turn-model"),
    )

    assert title == "帮" * 60


@pytest.mark.asyncio
async def test_generate_session_title_from_message_does_not_cut_long_multiword_title() -> None:
    """10 个正常长度的英文单词即使总长超过 60 字符也不能被拦腰截断成半个
    词，那正是词数限制要避免的问题——字符数兜底是逐词应用的，正常单词
    不受影响（见 PR #1773 review 意见）。"""

    class RecordingLLM:
        async def complete(self, messages, *, config=None, **kwargs):
            del messages, config, kwargs
            long_title = (
                "Analyze international financial reporting requirements "
                "and recommend implementation improvements"
            )
            return {
                "role": "assistant",
                "content": "ignored",
                "tool_calls": [
                    {
                        "function": {
                            "name": "submit_session_title",
                            "arguments": json.dumps({"title": long_title}),
                        }
                    }
                ],
            }

    title = await helpers_module.generate_session_title_from_message(
        RecordingLLM(),
        "please analyze the reporting requirements",
        llm_config=LLMRequestConfig(model="turn-model"),
    )

    assert title == (
        "Analyze international financial reporting requirements "
        "and recommend implementation improvements"
    )
    assert not title.endswith("r")


@pytest.mark.asyncio
async def test_generate_session_title_from_message_bounds_oversized_token_mixed_with_normal_words() -> None:
    """畸形结果里正常词和超长 token 混在一起时，「整个标题只有一个词」的
    判断会失效——超长 token 必须逐词裁剪，不能靠"词数不是 1"就放过
    （见 PR #1773 review 意见）。"""

    class RecordingLLM:
        async def complete(self, messages, *, config=None, **kwargs):
            del messages, config, kwargs
            long_title = "summary " + "帮" * 200
            return {
                "role": "assistant",
                "content": "ignored",
                "tool_calls": [
                    {
                        "function": {
                            "name": "submit_session_title",
                            "arguments": json.dumps({"title": long_title}),
                        }
                    }
                ],
            }

    title = await helpers_module.generate_session_title_from_message(
        RecordingLLM(),
        "帮我写一份报告",
        llm_config=LLMRequestConfig(model="turn-model"),
    )

    assert title == "summary " + "帮" * 60


@pytest.mark.asyncio
async def test_generate_session_title_from_message_blank_input_skips_llm_call() -> None:
    calls: list[str] = []

    class RecordingLLM:
        async def complete(self, *args: Any, **kwargs: Any) -> dict[str, Any]:
            calls.append("called")
            return {}

    title = await helpers_module.generate_session_title_from_message(
        RecordingLLM(),
        "   ",
        llm_config=LLMRequestConfig(model="turn-model"),
    )

    assert title is None
    assert calls == []


@pytest.mark.asyncio
async def test_generate_session_title_from_message_failure_returns_none(
    caplog: pytest.LogCaptureFixture,
) -> None:
    class FailingLLM:
        async def complete(self, *args: Any, **kwargs: Any) -> dict[str, Any]:
            raise TimeoutError("title request timed out")

    with caplog.at_level(logging.WARNING, logger="blade_agent.host._engine_helpers"):
        title = await helpers_module.generate_session_title_from_message(
            FailingLLM(),
            "帮我写一份季度报告",
            llm_config=LLMRequestConfig(model="slow-model"),
        )

    assert title is None
    assert "early title generation request failed" in caplog.text


def test_engine_registers_tool_providers_by_capability(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:

    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        execution_runtime=_FileOnlyRuntime(),
    )

    assert engine.tool_registry.provider_names() == ["builtin", "fork", "workflow"]


@pytest.mark.asyncio
async def test_engine_preserves_runner_chat_start_denial(tmp_path):
    engine = _new_engine(tmp_path)
    sid = engine.create_session("intent")
    denied = RunResult(status="completed", finish_reason="chat_start_denied", output="工作时间禁止闲聊", turns_used=0)
    _attach_runner(engine, result=denied)
    result = await engine.chat(sid, "hello")
    assert result is denied and "禁止闲聊" in result.output and result.turns_used == 0
    # Go TestChatStartDenialOutcome proves no model call and the durable denial outcome.


@pytest.mark.asyncio
async def test_runner_hook_query_uses_session_hook_authority(monkeypatch, tmp_path):
    from blade_agent.server.routes import internal_runner
    engine = _new_engine(tmp_path, runtime=_FileOnlyRuntime())
    sid = engine.create_session("intent")
    expected = engine.resources.store_for(sid)
    configs = [{"hooks": {"PreToolUse": [{"matcher": ".*", "hooks": [{"command": "deny"}]}]}}]
    def discover(store):
        assert store.meta_root == expected.meta_root
        return configs
    monkeypatch.setattr(internal_runner, "discover_hook_files", discover)
    result = await internal_runner.get_hook_configs(internal_runner.RunLookup(session_id=sid, user_id=engine.get_session(sid).user_id), engine=engine)
    assert result == {"configs": configs}
    # Go TestChildToolUsesHooks exercises these same hooks for child tools.


@pytest.mark.asyncio
async def test_resolve_account_sync_token_is_independent_of_chat_turn_scope(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """AccountSync 触发时经常不在任何活跃 chat 轮次里(去抖后台任务/纯 GET 列表路由),

    不能像 SkillUseService 那样借用 _active_registry_tokens(那份缓存只在一轮
    chat 的作用域内存在)。这里必须走 get_registry_pat_for_user_async——按
    user_id 找持久 PAT,不依赖任何"当前正在处理的请求"。
    """
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        execution_runtime=_FileOnlyRuntime(),
    )
    session_id = engine.create_session("intent", user_id="u1")
    assert not engine._active_registry_tokens  # 没有任何活跃 chat 轮次

    # 未注入 resolver(Host 单独使用,没有 Server 组合层)时安静跳过,不 import Server
    assert await engine._resolve_account_sync_token(session_id) is None

    calls: list[str] = []

    async def fake_pat(user_id: str) -> str:
        calls.append(user_id)
        return "durable-pat"

    engine.set_account_pat_resolver(fake_pat)
    token = await engine._resolve_account_sync_token(session_id)

    assert token == "durable-pat" and calls == ["u1"]


def test_instruction_runtime_resolver_uses_run_command_capability() -> None:
    engine = Engine.__new__(Engine)
    local_runtime = object.__new__(LocalExecutionRuntime)
    engine._execution_runtime = local_runtime
    assert engine._instruction_runtime_for_session("session-1") is local_runtime

    custom_runtime = SimpleNamespace(run_command=lambda *args, **kwargs: None)
    engine._execution_runtime = custom_runtime
    assert engine._instruction_runtime_for_session("session-1") is custom_runtime

    session_runtime = SimpleNamespace(
        runtime_for_session=lambda session_id: (
            custom_runtime if session_id == "session-1" else None
        )
    )
    engine._execution_runtime = session_runtime
    assert engine._instruction_runtime_for_session("session-1") is custom_runtime

    engine._execution_runtime = _FileOnlyRuntime()
    assert engine._instruction_runtime_for_session("session-1") is None


def test_root_prompt_keeps_session_setup_without_runtime_discovery(
    tmp_path: Path,
) -> None:
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        execution_runtime=_FileOnlyRuntime(),
    )
    session_id = engine.create_session("intent")
    engine.session_manager.write_session_setup_snapshot(
        session_id,
        {
            "biz_role_id": "legal",
            "prompt_source": "PERSISTED ROOT ROLE {{ session.id }}",
        },
    )

    prompt = engine.runtime_services._build_prompt(
        message="hello",
        template=None,
        solution=None,
        session_id=session_id,
        mode=EXECUTING_MODE,
        session_user_id=None,
        session_dir=engine.session_manager.user_workspace(session_id),
        tools=[],
        registry_allowed=False,
    )

    assert prompt.assemble_context is not None
    inline = prompt.assemble_context.instruction_inline_sources
    assert len(inline) == 1
    assert inline[0].scope == "solution-role"
    assert inline[0].content == "PERSISTED ROOT ROLE {{ session.id }}"


def test_engine_create_session_uses_timestamped_short_id(tmp_path: Path) -> None:
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )

    session_id = engine.create_session("intent")

    assert re.fullmatch(r"\d{4}-\d{4}-\d{4}-[a-z0-9]{8}", session_id)


def test_engine_get_tasks_reads_plan_status_history(tmp_path: Path) -> None:
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )
    session_id = engine.create_session("intent")
    history = engine.session_manager.history_store(session_id)
    history.append(
        {
            "kind": "plan_status",
            "loop_name": "root",
            "data": {
                "plan_yaml": (
                    "title: demo\n"
                    "objective: ship it\n"
                    "steps:\n"
                    "  - label: first step\n"
                    "    status: running\n"
                ),
                "statuses": {"1": "running"},
            },
        }
    )

    assert engine.get_tasks(session_id) == [
        {
            "id": "1",
            "goal": "first step",
            "skills": [],
            "depends_on": [],
            "status": "in_progress",
            "result_summary": "",
            "number": "1",
        }
    ]


@pytest.mark.asyncio
async def test_engine_exit_planning_mode_emits_task_sync_and_persists_plan_status(
    tmp_path: Path,
) -> None:
    handler = _RecordingEventHandler()
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        event_handler=handler,
    )
    session_id = engine.create_session("intent")
    user_workspace = engine.session_manager.sandbox_workspace_for_session(session_id)
    user_workspace.mkdir(parents=True, exist_ok=True)
    (user_workspace / "PLAN.yaml").write_text(
        "title: demo\nobjective: ship it\nsteps:\n  - label: first step\n",
        encoding="utf-8",
    )
    engine.enter_planning_mode(session_id)

    result = await engine.exit_planning_mode(session_id)
    entries = engine.session_manager.history_store(session_id).entries()

    assert result["task_count"] == 1
    assert [entry.get("kind") for entry in entries] == [
        "mode_change",
        "plan_status",
        "planning_summary",
        "mode_change",
    ]
    assert entries[-1]["data"] == {"from": "planning", "to": "executing"}
    mode_events = [event for event in handler.events if event.type == "mode:change"]
    mode_entries = [entry for entry in entries if entry.get("kind") == "mode_change"]
    assert [event.payload["entry_id"] for event in mode_events] == [
        entry["id"] for entry in mode_entries
    ]
    task_event = next(event for event in handler.events if event.type == "task:synced")
    assert task_event.payload["tasks"] == [
        {
            "id": "1",
            "goal": "first step",
            "skills": [],
            "depends_on": [],
            "status": "pending",
            "result_summary": "",
            "number": "1",
        }
    ]


@pytest.mark.asyncio
async def test_engine_delete_session_stops_chat_before_removing_session(tmp_path):
    engine = _new_engine(tmp_path)
    sid = engine.create_session("intent")
    runner = _attach_runner(engine)
    runner.state.return_value = RunState(sid, "active-run", "running")
    order = []
    async def stop(ticket):
        assert ticket == RunTicket(sid, "active-run")
        order.append("stop")
    async def observed(ticket):
        assert ticket == RunTicket(sid, "active-run")
        order.append("end")
    async def delete(session_id, operation, payload):
        assert (session_id, operation, payload) == (sid, "delete", {})
        assert order == ["stop", "end"]
        engine.session_manager.index.delete(sid)
        return {"deleted": True}
    runner.stop.side_effect, runner.observe_end.side_effect = stop, observed
    runner.maintain_session = AsyncMock(side_effect=delete)
    assert await engine.delete_session_async(sid)
    assert engine.get_session(sid) is None


@pytest.mark.asyncio
@pytest.mark.parametrize(("status", "preparing"), [("succeeded", False), ("failed", False), ("lost", False), ("cancelled", False), ("lost", True), ("cancelled", True)])
async def test_engine_background_callback_never_starts_a_duplicate_run(monkeypatch, tmp_path, status, preparing):
    engine = _new_engine(tmp_path)
    sid = engine.create_session("intent")
    runner = _attach_runner(engine)
    if preparing:
        runner.state.return_value = RunState(sid, "preparing", "running")
    engine.chat = AsyncMock()
    engine._on_background_task_completed(sid, {"id": "task-1", "status": status})
    await asyncio.sleep(0)
    engine.chat.assert_not_called()
    runner.submit.assert_not_awaited()
    assert engine._background_wakeup_tasks == {}
    # Go background tests cover wake, lost/cancelled filtering, dedup and owned sessions.


@pytest.mark.asyncio
async def test_background_finalization_respects_memory_review_gate(monkeypatch, tmp_path):
    from datetime import datetime, timezone
    from blade_agent.server import runner_finalization as finalization
    engine = _new_engine(tmp_path, memory=True)
    sid = engine.create_session("intent")
    source = _finalization_job(engine, sid, task="memory")
    source["run_spec"]["start_reason"] = "background-completion"
    source["run_end"]["timestamp"] = datetime.now(timezone.utc).isoformat()
    llm = Mock(side_effect=AssertionError("memory must wait for idle window"))
    monkeypatch.setattr(engine, "_get_session_llm", llm)
    with pytest.raises(finalization.MemoryReviewNotReady, match="idle_window"):
        await finalization.generate_finalization(engine, source)
    llm.assert_not_called()


@pytest.mark.asyncio
async def test_engine_background_completion_does_not_trigger_chat_when_running(tmp_path):
    engine = _new_engine(tmp_path)
    sid = engine.create_session("intent")
    runner = _attach_runner(engine)
    runner.state.return_value = RunState(sid, "active", "running")
    engine.chat = AsyncMock()
    engine._on_background_task_completed(sid, {"id": "task-1", "status": "succeeded"})
    await asyncio.sleep(0)
    engine.chat.assert_not_called()
    runner.submit.assert_not_awaited()
    # Go TestBackgroundScannerSkipsOwnedSession exercises the real lock, then wake after release.


@pytest.mark.asyncio
async def test_engine_skill_stats_and_session_skills_use_skill_id(
    tmp_path: Path,
) -> None:
    local_dir = tmp_path / "skills"
    _write_skill_doc(
        local_dir,
        make_skill_disk_path("finance", "close"),
        "finance/close",
        "月结技能",
    )

    engine = Engine(
        local_dir,
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        skill_registry=SkillRegistry(local_dir, registry_url=""),
    )
    session_id = engine.create_session("intent", template_id=TemplateId.SHIP_ATTACK)
    builtin_ids = {meta.skill_id for meta in engine._builtin_skills}
    stats = await engine.get_skill_stats(session_id)
    assert set(stats["loaded_skill_names"]) == {"finance/close", *builtin_ids}
    assert stats["loaded_skill_count"] == len(builtin_ids) + 1

    session_skills = await engine.list_session_skills(session_id)
    assert {item["skill_id"] for item in session_skills} == {
        "finance/close",
        *builtin_ids,
    }
    assert next(
        item for item in session_skills if item["skill_id"] == "finance/close"
    )["path"] == (
        f"/root/.blade/runtime/{session_id}/skills/finance/close/SKILL.md"
    )
    assert {item["skill_id"] for item in engine.list_skills()} == {
        "finance/close",
        *builtin_ids,
    }
    assert next(
        item for item in engine.list_skills() if item["skill_id"] == "finance/close"
    )["path"] == ""
    assert engine.search_skills("月结")[0]["skill_id"] == "finance/close"
    for items in (session_skills, engine.list_skills()):
        assert all(item["builtin"] == (item["skill_id"] in builtin_ids) for item in items)
    assert engine.search_skills("月结")[0]["builtin"] is False
    builtin_id = next(iter(builtin_ids))
    assert next(
        item for item in engine.search_skills(builtin_id) if item["skill_id"] == builtin_id
    )["builtin"] is True

    # HTTP workers do not own the daemon WebSocket; their paths come from the
    # persisted daemon record instead of a process-local connection.
    engine._session_runtime_index = SimpleNamespace(
        get=lambda _sid: SimpleNamespace(runtime_type="daemon", daemon_id="daemon-1")
    )
    engine._daemon_registry = SimpleNamespace(get=lambda _did: None)
    engine._daemon_store = SimpleNamespace(
        get_instance=lambda _did: SimpleNamespace(blade_home="/home/alice/.blade")
    )
    daemon_skills = await engine.list_session_skills(session_id)
    assert next(
        item for item in daemon_skills if item["skill_id"] == "finance/close"
    )["path"] == (
        f"/home/alice/.blade/runtime/{session_id}/skills/finance/close/SKILL.md"
    )
    assert any(
        item["builtin"]
        and item["path"].startswith("/home/alice/.blade/.agents/skills/")
        for item in daemon_skills
    )


@pytest.mark.asyncio
async def test_engine_chat_requires_configured_runner(tmp_path):
    engine = _new_engine(tmp_path)
    sid = engine.create_session("intent")
    engine.ensure_user_home_async = AsyncMock()
    with pytest.raises(RuntimeError, match="Runner transport is not configured"):
        await engine.chat(sid, "hello")
    assert engine.session_manager.history_store(sid).entries() == []


@pytest.mark.asyncio
@pytest.mark.parametrize("recorded,expected", [(None, "/work"), ("", ""), ("/after-cd", "/after-cd")], ids=["old-record-fallback", "explicit-empty", "final-cwd"])
async def test_followup_records_final_workspace_path(monkeypatch, tmp_path, recorded, expected):
    from blade_agent.server import runner_finalization as finalization
    engine = _new_engine(tmp_path)
    sid = engine.create_session("intent")
    source = _finalization_job(engine, sid)
    if recorded is not None:
        source["run_end"]["workspace_cwd"] = recorded
    monkeypatch.setattr(finalization, "generate_conversation_followup", AsyncMock(return_value={"recaption": "done"}))
    result = await finalization.generate_finalization(engine, source)
    assert result["records"][0]["data"]["console_cwd"] == expected
