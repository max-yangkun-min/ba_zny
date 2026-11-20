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
    return Engine( tmp_path / "workspace", EngineConfig(model="engine-model", model_auth_mode="none", supports_vision=False),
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


@pytest.mark.asyncio
async def test_engine_child_spec_uses_runtime_filtered_builtin_skills(monkeypatch, tmp_path):
    engine = _new_engine(tmp_path, runtime=_FileOnlyRuntime())
    sid = engine.create_session("intent", memory_enabled=False)
    monkeypatch.setattr(engine, "_builtin_skills", [])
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
    home, workspace = tmp_path / "runtime-home", tmp_path / "runtime-workspace"
    home.mkdir()
    workspace.mkdir()
    runtime = _BatchInstructionRuntime(home, workspace)
    engine = _new_engine(tmp_path, runtime=runtime)
    sid = engine.create_session("intent", memory_enabled=False)
    engine.session_manager.update_workspace_path(sid, str(workspace))
    context = WorkspaceRuntimeContext(host_path=workspace, tool_cwd=str(workspace), lease_binding="native:test",
                                      validate_host_path=False, runtime_home=str(home))
    monkeypatch.setattr(engine, "_workspace_context_for_session", lambda sid: context)
    monkeypatch.setattr(internal_runner, "_registry_token", AsyncMock(return_value=None))
    request = internal_runner.RunLookup(session_id=sid, user_id=engine.get_session(sid).user_id,
                                       input=internal_runner.ChatInput(message="update instructions"))
    root = await internal_runner.load_context_atoms(request, engine=engine)
    frozen = json.dumps(root, ensure_ascii=False)
    assert "RUNTIME HOME INSTRUCTION" in frozen
    assert "WORKSPACE BEFORE TOOL" in frozen
    assert runtime.calls == 1
    runtime.workspace_content = "WORKSPACE AFTER TOOL"
    child = await _child_spec(engine, sid, monkeypatch)
    child_context = json.dumps(child["context_atoms"], ensure_ascii=False)
    assert "RUNTIME HOME INSTRUCTION" in child_context
    assert "WORKSPACE AFTER TOOL" in child_context and "WORKSPACE BEFORE TOOL" not in child_context
    assert runtime.calls == 2
    assert json.dumps(root, ensure_ascii=False) == frozen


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
    from tests._helpers.sandbox import use_bss_sandbox_for_test
    use_bss_sandbox_for_test(engine, sid)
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

        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        memory_client=FakeMem0Client(),
    )

    assert isinstance(engine._llm, TracingLLMClient)
    assert engine._tracing_provider is tracing_provider
    assert engine.runtime_services.config.default_model == engine._llm.default_model
    assert engine._tracing_provider is tracing_provider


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
    context = json.dumps(child["context_atoms"], ensure_ascii=False)
    assert "我不写代码" in context and "我不写代码" not in child["system_prompt"]
    assert len(reads) == len(builds) == 1
    assert all(thread != loop_thread for thread in [*reads, *builds])
    assert child["context_atoms"]
    assert "context_records" not in child and "context_messages" not in child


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
            {"target": "/root/年度经营/报告.md", "label": " 年度  报告 "},
            {"target": "./看板.html", "label": "看板"},
            {"target": "https://demo.example.com/app", "label": "在线演示"},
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


def test_engine_registers_tool_providers_by_capability(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    engine = Engine(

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

        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        execution_runtime=_FileOnlyRuntime(),
    )
    session_id = engine.create_session("intent", user_id="u1")
    assert not engine._active_registry_tokens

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

        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )

    session_id = engine.create_session("intent")

    assert re.fullmatch(r"\d{4}-\d{4}-\d{4}-[a-z0-9]{8}", session_id)


def test_engine_get_tasks_reads_plan_status_history(tmp_path: Path) -> None:
    engine = Engine(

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
    await engine.switch_mode(session_id, "planning")

    result = await engine.switch_mode(session_id, "executing")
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


@pytest.mark.asyncio
async def test_engine_skill_stats_and_session_skills_use_skill_id(
    tmp_path: Path,
) -> None:
    engine = Engine(

        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        skill_registry=SkillRegistry(registry_url=""),
    )
    session_id = engine.create_session("intent")
    _write_skill_doc(engine.session_manager.sandbox_skill_root(session_id), make_skill_disk_path("finance", "close"), "finance/close", "月结技能")
    builtin_ids = {meta.skill_id for meta in engine._builtin_skills}
    stats = await engine.get_skill_stats(session_id)
    expected_ids = {"finance/close", "background_tasks", *builtin_ids}
    assert set(stats["loaded_skill_names"]) == expected_ids
    assert stats["loaded_skill_count"] == len(expected_ids)

    session_skills = await engine.list_session_skills(session_id)
    assert {item["skill_id"] for item in session_skills} == expected_ids
    assert next(
        item for item in session_skills if item["skill_id"] == "finance/close"
    )["path"] == (
        f"/opt/blade/skills/session/{session_id}/finance/close/SKILL.md"
    )
    assert {item["skill_id"] for item in engine.list_skills()} == builtin_ids
    assert engine.search_skills("月结") == []
    for items in (session_skills, engine.list_skills()):
        assert all(item["builtin"] == (item["skill_id"] in builtin_ids) for item in items)
    builtin_id = next(iter(builtin_ids))
    assert next(
        item for item in engine.search_skills(builtin_id) if item["skill_id"] == builtin_id
    )["builtin"] is True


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


@pytest.mark.asyncio
async def test_engine_capability_binding_survives_query_services_and_reprojects_skills(tmp_path):
    from blade_agent.host.prompting.context_projector import ContextProjector
    from blade_agent.host.prompting.types import Present
    from blade_agent.host.skills import SkillMeta
    from blade_agent.host.sessions.context import ContextBuilder

    engine = _new_engine(tmp_path, runtime=_FileOnlyRuntime())
    sid = engine.create_session("browser capability changes", user_id="owner", memory_enabled=False)
    engine._builtin_skills = [
        SkillMeta(skill_id=name, description=name, md_path=str(tmp_path / name / "SKILL.md"))
        for name in ("sandbox-browser", "ordinary-files")
    ]
    state = {"status": "known", "capabilities": ["browser.use"]}
    seen = []

    def resolve(user_id):
        seen.append(user_id)
        if state.get("fail"):
            raise RuntimeError("authority unavailable")
        return state

    # The property deliberately builds a new query service each time.
    assert engine.runtime_services is not engine.runtime_services
    engine.set_platform_capabilities_resolver(resolve)
    history = engine.session_manager.history_store(sid)
    projector = ContextProjector()

    async def project():
        service = engine.runtime_services
        prompt = service._build_prompt(
            message="continue", solution=None, session_id=sid,
            mode=EXECUTING_MODE, session_user_id="owner",
            session_dir=engine.session_manager.user_workspace(sid), tools=[],
            registry_allowed=False, builtin_skills=engine._builtin_skills,
        )
        assembly = await service._complete_prompt_assembly(prompt)
        catalog = next(item for item in assembly.contexts if item.name == "skill-catalog")
        assert isinstance(catalog.result, Present)
        assert 'id="ordinary-files"' in catalog.result.value.content
        projection = projector.project(
            session_id=sid, context_builder=ContextBuilder(history), branch_tip=None,
            expected=(catalog,),
        )
        for entry in projection.history_entries:
            entry["id"] = history.append(entry)
        return catalog.result.value.content, projection.history_entries

    allowed, initial = await project()
    assert 'id="sandbox-browser"' in allowed
    assert len(initial) == 1
    assert (await project())[1] == ()
    state["capabilities"] = []
    denied, changed = await project()
    assert 'id="sandbox-browser"' not in denied
    assert len(changed) == 1
    assert changed[0]["data"]["reason"] == "changed"
    assert changed[0]["data"]["supersedes_entry_id"] == initial[0]["id"]
    state["status"] = "unknown"
    assert (await project())[1] == ()
    state["fail"] = True
    assert 'id="sandbox-browser"' not in (await project())[0]
    state.update(status="known", capabilities=["browser.use"], fail=False)
    restored, changed_back = await project()
    assert 'id="sandbox-browser"' in restored
    assert len(changed_back) == 1
    assert changed_back[0]["data"]["supersedes_entry_id"] == changed[0]["id"]
    assert seen and set(seen) == {"owner"}
    # Host callers without a configured authority keep their existing skill semantics.
    state["capabilities"] = []
    engine.set_platform_capabilities_resolver(None)
    assert 'id="sandbox-browser"' in (await project())[0]


@pytest.mark.asyncio
async def test_child_prompt_capability_failure_stays_off_event_loop_and_hides_only_browser(monkeypatch, tmp_path):
    from blade_agent.host.skills import SkillMeta

    engine = _new_engine(tmp_path, runtime=_FileOnlyRuntime())
    sid = engine.create_session("browser authority failure", user_id="owner", memory_enabled=False)
    engine._builtin_skills = [
        SkillMeta(skill_id=name, description=name, md_path=str(tmp_path / name / "SKILL.md"))
        for name in ("sandbox-browser", "ordinary-files")
    ]
    event_loop_thread = threading.get_ident()
    threads = []

    def unavailable(user_id):
        assert user_id == "owner"
        threads.append(threading.get_ident())
        raise RuntimeError("authority unavailable")

    engine.set_platform_capabilities_resolver(unavailable)
    result = await _child_spec(engine, sid, monkeypatch)
    catalog = next(atom for atom in result["context_atoms"] if atom["name"] == "skill-catalog")
    assert 'id="sandbox-browser"' not in catalog["value"]["content"]
    assert 'id="ordinary-files"' in catalog["value"]["content"]
    assert threads and all(thread != event_loop_thread for thread in threads)
