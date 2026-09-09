from __future__ import annotations

import asyncio
import base64
import contextlib
import json
import logging
import re
import shlex
import threading
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

import blade_agent.host._engine_helpers as helpers_module
import blade_agent.host._engine_fork_helper as fork_helper_module
import blade_agent.host._engine_memory as engine_memory_module
import blade_agent.host._engine_runtime as engine_runtime_module
import blade_agent.host.engine as engine_module
from blade_agent.core.hooks import HookContext, LlmRequestHookInput
from blade_agent.core.protocols.execution import ExecuteResult
from blade_agent.core.runtime.types import (
    AgentLoopResult,
    LLMRequestConfig,
    ToolCallContext,
    ToolResult,
)
from blade_agent.core.tracing import TracingLLMClient
from blade_agent.host.engine import Engine
from blade_agent.host.execution.local import LocalExecutionRuntime
from blade_agent.host.llm import EngineConfig
from blade_agent.host.memory import MemoryManagerResult
from blade_agent.host.orchestrator import (
    ChatResult,
    PromptBuildResult,
    PromptBuilder,
    WorkspaceRuntimeContext,
)
from blade_agent.host.prompting.types import (
    AssembledPrompt,
    ContextLoadContext,
)
from blade_agent.host.orchestrator.tool_registry_setup import build_mode_tool_registry
from blade_agent.host.sessions import TemplateId
from blade_agent.host.sessions.modes import EXECUTING_MODE
from blade_agent.host.tool_host.fork import ForkRequest
from blade_agent.host.skills import SkillRegistry
from blade_agent.host.user_profile import UserProfileProvider

from tests.test_orchestrator_chat import (
    _RecordingChatOrchestrator,
    _RecordingEventHandler,
    _RecordingTracingProvider,
    _StubLLM,
)
from tests.test_memory_service import FakeMem0Client
from tests._helpers import make_skill_disk_path


class _FileOnlyRuntime:
    def get_capabilities(self) -> set[str]:
        return {"filesystem"}

    def command_runner_for_session(self, session_id: str):
        del session_id
        return None

    def file_system_for_session(self, session_id: str):
        del session_id
        return object()

    def skill_runner_for_session(self, session_id: str):
        del session_id
        return None

    def background_manager_for_session(self, session_id: str):
        del session_id
        return None

    def drop_session(self, session_id: str) -> None:
        del session_id

    async def drop_session_async(self, session_id: str) -> None:
        del session_id

    async def reap_orphans_async(self) -> None:
        return None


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
async def test_engine_fork_uses_runtime_filtered_builtin_skills(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        memory_client=FakeMem0Client(),
    )
    session_id = engine.create_session("intent")
    captured: dict[str, Any] = {}

    async def fake_spawn_fork_agent(**kwargs: Any):
        captured.update(kwargs)
        return ToolResult(output="done")

    monkeypatch.setattr(engine_runtime_module, "spawn_fork_agent", fake_spawn_fork_agent)
    monkeypatch.setattr(engine, "_prompt_builtin_skills_for_session", lambda _sid: [])
    request = ForkRequest(
        description="子任务",
        prompt="处理日志",
        skill_id=None,
        context=ToolCallContext(
            session_id=session_id,
            loop_name="root",
            cwd=str(engine.session_manager.user_workspace(session_id)),
            mode="executing",
        ),
        tool_registry=engine._tool_registry,
    )

    await engine._spawn_fork_agent(request)

    assert captured["builtin_skills"] == []
    assert captured["session_solution_resolver"] == engine.get_session_solution


@pytest.mark.asyncio
async def test_root_and_fork_share_direct_instruction_runtime_resolver(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    runtime = _CommandRuntime()
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        execution_runtime=runtime,
    )
    session_id = engine.create_session("intent")
    captured: dict[str, Any] = {}

    async def fake_spawn_fork_agent(**kwargs: Any):
        captured.update(kwargs)
        return ToolResult(output="done")

    monkeypatch.setattr(engine_runtime_module, "spawn_fork_agent", fake_spawn_fork_agent)
    request = ForkRequest(
        description="子任务",
        prompt="处理日志",
        skill_id=None,
        context=ToolCallContext(
            session_id=session_id,
            loop_name="root",
            cwd=str(engine.session_manager.user_workspace(session_id)),
            mode="executing",
        ),
        tool_registry=engine._tool_registry,
    )

    await engine._spawn_fork_agent(request)

    root_resolver = engine._chat_orchestrator._instruction_runtime_resolver
    child_resolver = captured["instruction_runtime_resolver"]
    assert root_resolver == child_resolver
    assert root_resolver(session_id) is runtime
    assert child_resolver(session_id) is runtime


@pytest.mark.asyncio
async def test_batch_runtime_instructions_reach_root_refresh_and_child(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    home = tmp_path / "runtime-home"
    workspace = tmp_path / "runtime-workspace"
    home.mkdir()
    workspace.mkdir()
    runtime = _BatchInstructionRuntime(home, workspace)
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "engine-workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        execution_runtime=runtime,
    )
    session_id = engine.create_session("intent")
    engine.session_manager.update_workspace_path(session_id, str(workspace))
    workspace_context = WorkspaceRuntimeContext(
        host_path=workspace,
        tool_cwd=str(workspace),
        lease_binding="native:test",
        validate_host_path=False,
        runtime_home=str(home),
        path_namespace="native",
    )
    engine._chat_orchestrator._workspace_context_resolver = (
        lambda _session_id: workspace_context
    )

    async def fake_root_agent_loop(**kwargs: Any) -> AgentLoopResult:
        initial = json.dumps(kwargs["history"], ensure_ascii=False)
        assert "RUNTIME HOME INSTRUCTION" in initial
        assert "WORKSPACE BEFORE TOOL" in initial
        await kwargs["system_prompt_resolver"]()

        assistant = {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "call-1",
                    "type": "function",
                    "function": {"name": "Write", "arguments": "{}"},
                }
            ],
        }
        tool = {"role": "tool", "tool_call_id": "call-1", "content": "done"}
        kwargs["on_entry"](assistant)
        kwargs["on_entry"](tool)
        runtime.workspace_content = "WORKSPACE AFTER TOOL"
        await kwargs["system_prompt_resolver"]()
        projected = await kwargs["hook_runner"].run_llm_request_hooks(
            LlmRequestHookInput(
                messages=[
                    {"role": "system", "content": kwargs["system_prompt"]},
                    *kwargs["history"],
                    assistant,
                    tool,
                ],
                turn_index=2,
                context=HookContext(
                    history=[],
                    session_id=session_id,
                    cwd=str(workspace),
                ),
            )
        )
        assert projected.changed is False
        refreshed = json.dumps(projected.messages, ensure_ascii=False)
        assert "RUNTIME HOME INSTRUCTION" in refreshed
        assert refreshed.count("WORKSPACE BEFORE TOOL") == 1
        assert "WORKSPACE AFTER TOOL" not in refreshed
        kwargs["on_entry"]({"role": "assistant", "content": "root done"})
        return AgentLoopResult(output="root done", turns_used=2)

    monkeypatch.setattr(
        "blade_agent.host.orchestrator.chat.agent_loop",
        fake_root_agent_loop,
    )
    result = await engine.chat(session_id, "update instructions")
    assert result.output == "root done"
    assert runtime.calls == 1

    child_capture: dict[str, Any] = {}

    async def fake_child_agent_loop(**kwargs: Any) -> AgentLoopResult:
        child_capture.update(kwargs)
        return AgentLoopResult(output="child done", turns_used=1)

    monkeypatch.setattr(fork_helper_module, "agent_loop", fake_child_agent_loop)
    request = ForkRequest(
        description="检查说明",
        prompt="读取当前说明",
        skill_id=None,
        context=ToolCallContext(
            session_id=session_id,
            loop_name="root",
            cwd=str(workspace),
            runtime_home=str(home),
            path_namespace="native",
            mode="executing",
        ),
        tool_registry=engine._tool_registry,
    )
    child_result = await engine._spawn_fork_agent(request)

    assert child_result.output == "child done"
    child_prompt = str(child_capture["history"][-1]["content"])
    assert "RUNTIME HOME INSTRUCTION" in child_prompt
    assert "WORKSPACE AFTER TOOL" in child_prompt
    assert "WORKSPACE BEFORE TOOL" not in child_prompt
    assert runtime.calls == 2


@pytest.mark.asyncio
async def test_engine_assembles_services_and_delegates_chat(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        kwargs["on_entry"]({"role": "assistant", "content": "assistant"})
        return AgentLoopResult(output="engine-output", turns_used=1)

    monkeypatch.setattr(
        "blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop
    )

    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        memory_client=FakeMem0Client(),
    )
    session_id = engine.create_session("intent")

    result = await engine.chat(session_id, "hello", model_override="chat-model")

    assert result.output == "engine-output"
    assert result.model == "chat-model"
    assert set(engine.tool_registry.provider_names()) == {
        "builtin",
        "bash",
        "file_ops",
            "fork",
            "skill",
            "workflow",
            "workspace",
        }


@pytest.mark.asyncio
async def test_engine_chat_falls_back_from_unavailable_session_model(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    captured: dict[str, Any] = {}

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured["model"] = kwargs["llm_config"].model
        kwargs["on_entry"]({"role": "assistant", "content": "assistant"})
        return AgentLoopResult(output="engine-output", turns_used=1)

    monkeypatch.setattr(
        "blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop
    )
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
    handler = _RecordingEventHandler()

    await engine.chat(session_id, "hello", event_handler=handler)

    assert resolved == [("localds/deepseek-v4-flash-0731", "user-1")]
    assert captured["model"] == "default-model"
    assert engine.get_session(session_id).model == "default-model"
    updated = next(event for event in handler.events if event.type == "session:updated")
    assert updated.payload["model"] == "default-model"


@pytest.mark.asyncio
async def test_general_chat_fork_inherits_solution_and_background_tools(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    captured: dict[str, Any] = {}

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured.update(kwargs)
        return AgentLoopResult(output="child-ok", turns_used=1)

    monkeypatch.setattr(fork_helper_module, "agent_loop", fake_agent_loop)
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )
    session_id = engine.create_session("验证 Solution 子智能体", user_id="user-1")
    session = engine.get_session(session_id)
    assert session is not None
    assert session.solution_id == "general_chat"

    root_registry = build_mode_tool_registry(
        engine.tool_registry,
        EXECUTING_MODE.tool_filter,
    )
    root_tool_names = {tool.name for tool in root_registry.list_tools()}
    assert {"fork:Agent", "bash:BgBash"} <= root_tool_names

    def take_background_notifications() -> list[dict[str, Any]]:
        return []

    def confirm_background_notified(_task_id: str) -> None:
        return None

    def on_background_task_completed(
        _session_id: str,
        _status: dict[str, Any],
    ) -> None:
        return None

    result = await root_registry.call_tool(
        "fork:Agent",
        {"description": "验证子智能体", "prompt": "检查工作区"},
        context=ToolCallContext(
            session_id=session_id,
            loop_name="root",
            cwd=str(engine.session_manager.sandbox_workspace_for_session(session_id)),
            mode="executing",
            max_turns=3,
            tool_registry=root_registry,
            take_background_notifications=take_background_notifications,
            confirm_background_notified=confirm_background_notified,
            on_background_task_completed=on_background_task_completed,
        ),
    )

    assert result.output == "child-ok"
    child_tool_names = {
        item["function"]["name"] for item in captured["get_tool_specs"]()
    }
    assert "BgBash" in child_tool_names
    assert "Agent" not in child_tool_names
    child_context = captured["context"]
    assert child_context.take_background_notifications is take_background_notifications
    assert child_context.confirm_background_notified is confirm_background_notified
    assert child_context.on_background_task_completed is on_background_task_completed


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
    assert engine.chat_orchestrator._llm is engine._llm
    assert engine.chat_orchestrator._tracing_provider is tracing_provider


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
async def test_spawn_fork_agent_uses_request_max_turns_and_propagates_finish_reason(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    captured: dict[str, Any] = {}
    child_entries: list[tuple[str, dict[str, Any]]] = []
    refreshed_system_prompts: list[str] = []
    event_loop_thread = threading.get_ident()

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured.update(kwargs)
        refreshed_system_prompts.append(await kwargs["system_prompt_resolver"]())
        return AgentLoopResult(
            output="child summary",
            turns_used=5,
            finish_reason="max_turns",
        )

    monkeypatch.setattr(fork_helper_module, "agent_loop", fake_agent_loop)

    session_info = SimpleNamespace(template_id="ship_attack")
    session_manager = SimpleNamespace(
        index=SimpleNamespace(
            get=lambda session_id: session_info if session_id == "session-1" else None
        ),
        get_session_config=lambda session_id: SimpleNamespace(
            model="session-model", enable_thinking=True
        ),
        read_session_setup_snapshot=lambda session_id: None,
        blade_meta_dir=lambda session_id: tmp_path / ".blade" / session_id,
        user_workspace=lambda session_id: tmp_path,
        sandbox_workspace_for_session=lambda session_id: tmp_path,
        workspace_display_path=lambda session_id: str(tmp_path),
        context_builder=lambda session_id: SimpleNamespace(
            build_llm_context=lambda: []
        ),
        mode_manager=SimpleNamespace(get_spec=lambda mode: EXECUTING_MODE),
    )
    prompt_build_kwargs: dict[str, Any] = {}
    prompt_build_threads: list[int] = []

    class _ForkPromptBuilder:
        """Real snapshot + Context load, stubbed frozen system prompt."""

        def __init__(self) -> None:
            self._delegate = PromptBuilder()

        def build_prompt(self, **kwargs: Any) -> PromptBuildResult:
            prompt_build_threads.append(threading.get_ident())
            prompt_build_kwargs.update(kwargs)
            snapshot = self._delegate.build_prompt(**kwargs)
            assert snapshot.assembly is not None
            return PromptBuildResult(
                system_prompt="system prompt",
                assembly=replace(snapshot.assembly, system_prompt="system prompt"),
                assemble_context=snapshot.assemble_context,
            )

        async def assemble_contexts(
            self,
            load_context: ContextLoadContext,
            *,
            system: AssembledPrompt,
        ) -> AssembledPrompt:
            return await self._delegate.assemble_contexts(
                load_context, system=system
            )

    prompt_builder = _ForkPromptBuilder()
    tool_registry = SimpleNamespace(
        to_llm_schema=lambda: [],
        call_tool=object(),
        resolve_from_llm=lambda name: name,
        list_tools=lambda: [],
    )
    request = ForkRequest(
        description="子任务",
        prompt="处理日志",
        skill_id=None,
        context=ToolCallContext(
            session_id="session-1",
            loop_name="root",
            cwd=str(tmp_path),
            mode="executing",
            max_turns=9,
            trace_context={
                "X-Trace-Session-Id": "session-1",
                "X-Trace-Chat-Run-Id": "sdk-run-1",
                "X-Trace-Loop-Name": "root",
                "X-Trace-Source": "sdk",
            },
        ),
        tool_registry=tool_registry,
        max_turns=9,
    )

    profile_read_threads: list[int] = []

    def _read_profile(user_id: str) -> dict[str, str]:
        profile_read_threads.append(threading.get_ident())
        return {"coding_experience": "我不写代码"}

    profile_provider = UserProfileProvider(_read_profile, ttl_seconds=0)
    result = await fork_helper_module.spawn_fork_agent(
        request=request,
        session_manager=session_manager,
        skill_registry=SimpleNamespace(get_body=lambda skill_id: ""),
        builtin_skills=[SimpleNamespace(skill_id="blade-cli")],
        prompt_builder=prompt_builder,
        llm=_StubLLM(),
        event_handler=None,
        on_entry=lambda loop_name, entry: child_entries.append((loop_name, entry)),
        user_profile_provider=profile_provider,
        user_profile_subject_resolver=lambda _session_id: "user-1",
    )

    assert captured["max_turns"] == 9
    assert captured["context"].max_turns == 9
    assert captured["pause_on_tools"] == {"builtin:AskUserQuestion"}
    assert captured["on_entry"] is not None
    assert captured["llm_config"].extra_headers["X-Trace-Source"] == "sdk"
    assert captured["history"][-1]["role"] == "user"
    assert "# 你的任务" in captured["history"][-1]["content"]
    assert "处理日志" in captured["history"][-1]["content"]
    assert "你是一个子智能体" in prompt_build_kwargs["base_prompt"]
    assert "禁止派生子智能体" in prompt_build_kwargs["base_prompt"]
    assert [skill.skill_id for skill in prompt_build_kwargs["skills"]] == ["blade-cli"]
    # 用户偏好现在是 Context：随子 agent 的 Context 快照拼进它的用户消息，
    # 不再作为 build_prompt 的 kwargs 进入 system prompt。
    assert "我不写代码" in captured["history"][-1]["content"]
    assert callable(captured["system_prompt_resolver"])
    assert refreshed_system_prompts == ["system prompt"]
    # 每次派生只加载一次 Context 快照：用户偏好和 prompt 构建都在线程池里跑，
    # 不阻塞事件循环。
    assert len(profile_read_threads) == 1
    assert all(thread_id != event_loop_thread for thread_id in profile_read_threads)
    assert len(prompt_build_threads) == 1
    assert all(thread_id != event_loop_thread for thread_id in prompt_build_threads)
    assert result.output == "child summary"
    assert result.metadata == {"finish_reason": "max_turns"}
    assert child_entries == []


@pytest.mark.asyncio
async def test_spawn_fork_agent_appends_child_pause_entry_when_child_pauses(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    history_entries: list[dict[str, Any]] = []

    class _HistoryStore:
        def append(
            self, entry: dict[str, Any], *, branch_tip: str | None = None
        ) -> str:
            del branch_tip
            history_entries.append(entry)
            return str(len(history_entries))

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        return AgentLoopResult(
            output="",
            turns_used=1,
            finish_reason="paused",
            pause_tool={
                "name": "builtin:AskUserQuestion",
                "tool_call_id": "ask-child-1",
                "arguments": {"questions": [{"question": "订单编号是什么？"}]},
            },
        )

    monkeypatch.setattr(fork_helper_module, "agent_loop", fake_agent_loop)

    session_info = SimpleNamespace(template_id="ship_attack", user_id="user-1")
    session_manager = SimpleNamespace(
        index=SimpleNamespace(
            get=lambda session_id: session_info if session_id == "session-1" else None
        ),
        get_session_config=lambda session_id: SimpleNamespace(
            model="session-model", enable_thinking=True
        ),
        read_session_setup_snapshot=lambda session_id: None,
        blade_meta_dir=lambda session_id: tmp_path / ".blade" / session_id,
        user_workspace=lambda session_id: tmp_path,
        sandbox_workspace_for_session=lambda session_id: tmp_path,
        workspace_display_path=lambda session_id: str(tmp_path),
        context_builder=lambda session_id: SimpleNamespace(
            build_llm_context=lambda: []
        ),
        mode_manager=SimpleNamespace(
            get_spec=lambda mode: SimpleNamespace(
                id=mode, title="执行模式", prompt="", tool_filter=None
            )
        ),
        history_store=lambda session_id: _HistoryStore(),
    )
    prompt_builder = SimpleNamespace(
        build_prompt=lambda **kwargs: PromptBuildResult(system_prompt="system prompt")
    )
    tool_registry = SimpleNamespace(
        to_llm_schema=lambda: [],
        call_tool=object(),
        resolve_from_llm=lambda name: name,
        list_tools=lambda: [],
        list_runtime_names=lambda: [],
    )
    request = ForkRequest(
        description="子任务",
        prompt="处理日志",
        skill_id=None,
        context=ToolCallContext(
            session_id="session-1",
            loop_name="root",
            cwd=str(tmp_path),
            mode="executing",
            max_turns=9,
        ),
        tool_registry=tool_registry,
        max_turns=9,
        parent_tool_call_id="fork-call-1",
    )

    result = await fork_helper_module.spawn_fork_agent(
        request=request,
        session_manager=session_manager,
        skill_registry=SimpleNamespace(get_body=lambda skill_id: ""),
        prompt_builder=prompt_builder,
        llm=_StubLLM(),
        event_handler=None,
        on_entry=lambda loop_name, entry: None,
    )

    assert result.pause is not None
    assert any(
        entry.get("kind") == "child_pause"
        and entry.get("loop_name") == "root"
        and entry.get("data", {}).get("child_pause_tool_call_id") == "ask-child-1"
        and entry.get("data", {}).get("parent_fork_tool_call_id") == "fork-call-1"
        for entry in history_entries
    )


@pytest.mark.asyncio
async def test_engine_persists_askuser_answer_before_chat(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        kwargs["on_entry"]({"role": "assistant", "content": "assistant"})
        return AgentLoopResult(output="engine-output", turns_used=1)

    monkeypatch.setattr(
        "blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop
    )

    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )
    session_id = engine.create_session("intent")

    await engine.chat(
        session_id,
        "hello",
        askuser_answer={"tool_call_id": "ask-1", "answer": "yes"},
    )

    entries = engine.session_manager.history_store(session_id).entries()
    context_names = [
        entry["data"]["contribution_name"]
        for entry in entries
        if entry["kind"] == "context"
    ]
    assert [entry["kind"] for entry in entries] == [
        "ask_user_answer",
        *["context"] * len(context_names),
        "message",
        "message",
    ]
    # 关键不变量：ask_user_answer 先落库，Context 全部排在它之后、用户消息之前。
    assert context_names == [
        "platform-network-reach",
        "date-info",
        "runtime-web-capabilities",
        "runtime-working-directory",
        "skill-catalog",
        "memory",
        "skill-recommendations",
    ]
    assert entries[0]["data"] == {"tool_call_id": "ask-1", "answer": "yes"}


@pytest.mark.asyncio
async def test_engine_queues_and_finalizes_followup_and_memory(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    captured: dict[str, Any] = {}

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        kwargs["on_entry"]({"role": "assistant", "content": "assistant-output"})
        return AgentLoopResult(output="assistant-output", turns_used=1)

    monkeypatch.setattr(
        "blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop
    )
    monkeypatch.setattr(helpers_module, "is_low_value_session", lambda all_msgs: False)

    async def fake_followup(
        llm: Any,
        conversation: list[dict[str, Any]],
        *,
        needs_title: bool,
        llm_config: LLMRequestConfig | None = None,
        trace_context: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        captured["followup_trace_context"] = trace_context
        captured["followup_llm_config"] = llm_config
        captured["conversation"] = conversation
        captured["needs_title"] = needs_title
        return {
            **({"title": "生成标题"} if needs_title else {}),
            "recaption": "本轮工作已经完成",
            "suggestions": ["继续验证", "查看结果", "开始下一项"],
            "final_artifacts": [
                {"kind": "file", "target": "报告.md", "label": "分析报告"}
            ],
            "feedback_eligible": True,
            "feedback_scope": "latest_result",
        }

    monkeypatch.setattr(
        engine_module, "generate_conversation_followup", fake_followup
    )

    async def fake_memory_manager_run(self, context):
        captured["memory_manager_llm"] = self._llm
        captured["memory_manager_config"] = self._config
        captured["memory_manager_context"] = context
        return MemoryManagerResult(
            actions=[{"tool": "finish"}], finish_reason="done", tool_calls=1
        )

    monkeypatch.setattr(
        engine_memory_module.MemoryManagerAgent,
        "run",
        fake_memory_manager_run,
    )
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
    session_id = engine.create_session("")

    await engine.chat(session_id, "hello")
    pending_title = engine.take_pending_session_title(session_id)
    assert pending_title is not None
    pending_title["plan_statuses"] = ["done", "pending"]
    assert [
        {key: value for key, value in message.items() if key != "_entry_id"}
        for message in pending_title["conversation"][-2:]
    ] == [
        {"role": "user", "content": "hello"},
        {"role": "assistant", "content": "assistant-output"},
    ]
    assert pending_title["needs_title"] is True
    assert pending_title["llm_config"].model == "engine-model"
    assert set(pending_title["trace_context"]) == {
        "X-Session-ID",
        "X-Trace-Chat-Run-Id",
        "X-Trace-Loop-Name",
        "X-Trace-Session-Id",
        "X-Trace-Source",
    }
    assert pending_title["trace_context"]["X-Trace-Loop-Name"] == "root"
    assert pending_title["trace_context"]["X-Trace-Session-Id"] == session_id

    await engine.finalize_pending_session_title(session_id, pending_title)
    assert engine.get_session(session_id).intent == "生成标题"
    assert captured["followup_llm_config"] is pending_title["llm_config"]
    assert captured["conversation"][-1]["content"] == (
        "<plan-status>当前计划步骤状态仅用于结果资格判断："
        "pending=1, done=1</plan-status>"
    )
    projected_history = engine.get_messages(session_id)
    assert projected_history[-1]["kind"] == "post_chat_followup"
    assert projected_history[-1]["data"]["recaption"] == "本轮工作已经完成"
    assert projected_history[-1]["data"]["final_artifacts"] == [
        {"kind": "file", "target": "报告.md", "label": "分析报告"}
    ]
    assert projected_history[-1]["data"]["auto_title_generated"] is True
    assert projected_history[-1]["data"]["feedback_eligible"] is True
    assert projected_history[-1]["data"]["feedback_scope"] == "latest_result"

    await engine.chat(session_id, "second")
    pending_refresh = engine.take_pending_session_title(session_id)
    engine._pending_memory_extractions[session_id]["last_user_message_at"] = (
        "2000-01-01T00:00:00+00:00"
    )
    pending_memory = engine.take_pending_memory_extraction(session_id)
    assert pending_refresh is not None
    assert pending_refresh["needs_title"] is False
    assert pending_memory is not None
    assert pending_memory["user_id"] == "-1"
    assert pending_memory["skill_name"] is None

    await engine.finalize_pending_session_title(session_id, pending_refresh)
    await engine.finalize_pending_memory_extraction(session_id, pending_memory)

    assert engine.get_session(session_id).intent == "生成标题"
    assert captured["followup_trace_context"] == pending_refresh["trace_context"]
    assert captured["needs_title"] is False
    assert captured["memory_manager_llm"] is engine._llm
    assert captured["memory_manager_config"].extra_headers["X-Session-ID"] == session_id
    manager_context = captured["memory_manager_context"]
    assert manager_context.session_id == session_id
    assert manager_context.user_id == "-1"
    assert manager_context.biz_role_owner is None
    assert manager_context.skill_names == ()
    assert list(manager_context.messages) == pending_memory["messages"]
    assert engine._memory_store is not None


@pytest.mark.asyncio
async def test_manual_title_during_followup_prevents_auto_title(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    started = asyncio.Event()
    release = asyncio.Event()

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        kwargs["on_entry"]({"role": "assistant", "content": "完成"})
        return AgentLoopResult(output="完成", turns_used=1)

    async def slow_followup(*args: Any, **kwargs: Any) -> dict[str, Any]:
        started.set()
        await release.wait()
        return {
            "title": "不应写入的标题",
            "recaption": "本轮已经完成",
            "suggestions": ["继续一", "继续二", "继续三"],
        }

    monkeypatch.setattr(
        "blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop
    )
    monkeypatch.setattr(
        engine_module, "generate_conversation_followup", slow_followup
    )
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )
    session_id = engine.create_session("")
    await engine.chat(session_id, "开始")
    pending = engine.take_pending_session_title(session_id)

    finalizing = asyncio.create_task(
        engine.finalize_pending_session_title(session_id, pending)
    )
    await started.wait()
    engine.rename_session(session_id, "手动标题")
    release.set()

    assert await finalizing is None
    assert engine.get_session(session_id).intent == "手动标题"


@pytest.mark.asyncio
async def test_followup_runs_for_internal_wakeups_but_skips_headless_runs_and_title_stays_locked_across_branches(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        kwargs["on_entry"]({"role": "assistant", "content": "完成"})
        return AgentLoopResult(output="完成", turns_used=1)

    async def fake_followup(*args: Any, **kwargs: Any) -> dict[str, Any]:
        return {
            "title": "自动标题",
            "recaption": "已经完成",
            "suggestions": ["继续一", "继续二", "继续三"],
        }

    monkeypatch.setattr(
        "blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop
    )
    monkeypatch.setattr(
        engine_module, "generate_conversation_followup", fake_followup
    )
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )
    session_id = engine.create_session("")

    await engine.chat(session_id, "初始请求")
    pending = engine.take_pending_session_title(session_id)
    assert pending is not None
    await engine.finalize_pending_session_title(session_id, pending)

    await engine.chat(
        session_id,
        "<system-notification>后台任务完成</system-notification>",
    )
    pending = engine.take_pending_session_title(session_id)
    assert pending is not None
    await engine.finalize_pending_session_title(session_id, pending)

    await engine.chat(session_id, "隐藏运行", headless=True)
    assert engine.take_pending_session_title(session_id) is None

    await engine.chat(session_id, "可见请求")
    pending = engine.take_pending_session_title(session_id)
    assert pending is not None
    assert pending["needs_title"] is False
    await engine.finalize_pending_session_title(session_id, pending)
    history = engine.session_manager.history_store(session_id)
    history.checkout(pending["user_entry_id"], "before")
    engine.session_manager.index.set_intent(session_id, "")

    await engine.chat(session_id, "再次请求")
    pending = engine.take_pending_session_title(session_id)
    assert pending is not None
    assert pending["needs_title"] is False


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
async def test_followup_reuses_completed_turn_llm_config(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    captured: dict[str, Any] = {}

    async def fake_followup(llm, *args, **kwargs):
        captured["llm_config"] = kwargs["llm_config"]
        return {
            "title": "会话模型标题",
            "recaption": "",
            "suggestions": ["继续一", "继续二", "继续三"],
        }

    monkeypatch.setattr(
        engine_module, "generate_conversation_followup", fake_followup
    )
    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        kwargs["on_entry"]({"role": "assistant", "content": "好的"})
        return AgentLoopResult(output="好的", turns_used=1)

    monkeypatch.setattr(
        "blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop
    )
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="default-model"),
        llm_client=_StubLLM(),
    )
    engine.apply_model_configs(
        [
            EngineConfig(model="default-model"),
            EngineConfig(model="session-model"),
            EngineConfig(model="turn-model"),
        ],
        default_model="default-model",
    )
    session_id = engine.create_session("", model="session-model")

    await engine.chat(
        session_id,
        "测试本轮实际配置",
        model_override="turn-model",
        thinking_override=False,
    )
    pending = engine.take_pending_session_title(session_id)
    await engine.finalize_pending_session_title(session_id, pending)

    assert captured["llm_config"].model == "turn-model"
    assert captured["llm_config"].enable_thinking is False
    assert engine.get_session(session_id).intent == "会话模型标题"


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
async def test_finalize_pending_session_title_waits_for_pending_early_title_success(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """整轮任务如果跑得比早期标题生成还快，_queue_post_chat_tasks 算
    needs_title 时 session.intent 还是空的，会照常把 needs_title=True 存进
    pending 快照里。finalize_pending_session_title 真正发起 LLM 调用之前要
    等早期标题那次调用跑完（而不是直接跳过——那样如果早期标题随后失败会
    永久没有标题，见下一个测试），成功写入 intent 后就不该再重复生成
    （见 PR #1772 / #1773 review 意见）。"""
    captured: dict[str, Any] = {}

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        kwargs["on_entry"]({"role": "assistant", "content": "assistant-output"})
        return AgentLoopResult(output="assistant-output", turns_used=1)

    async def fake_followup(
        llm: Any,
        conversation: list[dict[str, Any]],
        *,
        needs_title: bool,
        llm_config: LLMRequestConfig | None = None,
        trace_context: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        captured["needs_title"] = needs_title
        return {
            **({"title": "不应写入的标题"} if needs_title else {}),
            "recaption": "本轮已经完成",
            "suggestions": ["继续一", "继续二", "继续三"],
        }

    monkeypatch.setattr(
        "blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop
    )
    monkeypatch.setattr(helpers_module, "is_low_value_session", lambda all_msgs: False)
    monkeypatch.setattr(
        engine_module, "generate_conversation_followup", fake_followup
    )

    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )
    session_id = engine.create_session("")

    await engine.chat(session_id, "hello")
    pending_title = engine.take_pending_session_title(session_id)
    assert pending_title is not None
    assert pending_title["needs_title"] is True

    # 模拟早期标题生成那次调用此刻仍在飞，随后成功写入 intent。
    pending_event = asyncio.Event()
    engine._pending_early_titles[session_id] = pending_event

    async def resolve_early_title_success() -> None:
        await asyncio.sleep(0)
        engine._session_manager.index.set_intent_if_empty(session_id, "早期标题已写入")
        engine._pending_early_titles.pop(session_id, None)
        pending_event.set()

    resolver = asyncio.create_task(resolve_early_title_success())
    try:
        await engine.finalize_pending_session_title(session_id, pending_title)
    finally:
        await resolver

    assert captured["needs_title"] is False
    assert engine.get_session(session_id).intent == "早期标题已写入"


@pytest.mark.asyncio
async def test_finalize_pending_session_title_falls_back_when_early_title_fails(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """早期标题那次调用如果最终失败/超时/返回空（不是被抢跑，是真的没写入
    intent），finalize_pending_session_title 必须照常跑兜底生成——否则会话
    永久没有标题，没有任何路径会重试（见 PR #1773 review 意见）。"""
    captured: dict[str, Any] = {}

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        kwargs["on_entry"]({"role": "assistant", "content": "assistant-output"})
        return AgentLoopResult(output="assistant-output", turns_used=1)

    async def fake_followup(
        llm: Any,
        conversation: list[dict[str, Any]],
        *,
        needs_title: bool,
        llm_config: LLMRequestConfig | None = None,
        trace_context: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        captured["needs_title"] = needs_title
        return {
            **({"title": "兜底生成的标题"} if needs_title else {}),
            "recaption": "本轮已经完成",
            "suggestions": ["继续一", "继续二", "继续三"],
        }

    monkeypatch.setattr(
        "blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop
    )
    monkeypatch.setattr(helpers_module, "is_low_value_session", lambda all_msgs: False)
    monkeypatch.setattr(
        engine_module, "generate_conversation_followup", fake_followup
    )

    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )
    session_id = engine.create_session("")

    await engine.chat(session_id, "hello")
    pending_title = engine.take_pending_session_title(session_id)
    assert pending_title is not None
    assert pending_title["needs_title"] is True

    # 模拟早期标题生成此刻仍在飞，随后失败——没有写入 intent。
    pending_event = asyncio.Event()
    engine._pending_early_titles[session_id] = pending_event

    async def resolve_early_title_failure() -> None:
        await asyncio.sleep(0)
        engine._pending_early_titles.pop(session_id, None)
        pending_event.set()

    resolver = asyncio.create_task(resolve_early_title_failure())
    try:
        await engine.finalize_pending_session_title(session_id, pending_title)
    finally:
        await resolver

    assert captured["needs_title"] is True
    assert engine.get_session(session_id).intent == "兜底生成的标题"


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
async def test_chat_start_hook_deny_blocks_turn(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """ChatStart deny 按 core/hooks.py 的事件语义拦截本轮:reason 直接作为回复,
    不进 agent loop。之前只记日志继续调 LLM,消息策略 hook 形同虚设。"""

    async def agent_loop_must_not_run(**kwargs: Any):
        raise AssertionError("deny 后不该进入 agent loop")

    monkeypatch.setattr(
        "blade_agent.host.orchestrator.chat.agent_loop", agent_loop_must_not_run
    )
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        memory_client=FakeMem0Client(),
    )

    class DenyRunner:
        has_hooks = True

        async def check_chat_start(self, ctx, message):
            from blade_agent.core.hooks import HookResult

            return HookResult(decision="deny", reason="工作时间禁止闲聊")

    engine._chat_orchestrator._hook_runner_factory = lambda sid, cwd, llm_hooks: DenyRunner()
    session_id = engine.create_session("intent")

    result = await engine.chat(session_id, "hello")

    assert "禁止闲聊" in result.output and result.turns_used == 0


@pytest.mark.asyncio
async def test_spawn_fork_threads_session_hook_runner(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """会话级 hook 必须同样约束子智能体——否则被 hook 拦截的操作换成
    fork/工作流步骤来做就能绕过。"""
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        execution_runtime=_FileOnlyRuntime(),
    )
    captured: dict[str, Any] = {}

    async def fake_spawn(**kwargs: Any):
        captured.update(kwargs)
        return ToolResult(output="ok")

    monkeypatch.setattr("blade_agent.host._engine_runtime.spawn_fork_agent", fake_spawn)
    from blade_agent.host.tool_host.fork import ForkRequest

    session_id = engine.create_session("intent")
    request = ForkRequest(
        description="d",
        prompt="p",
        context=ToolCallContext(session_id=session_id, loop_name="root", cwd="."),
        tool_registry=engine.tool_registry,
    )
    await engine._spawn_fork_agent(request)
    assert captured["hook_runner_resolver"] == engine.resources.hook_runner_for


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

    prompt = engine._chat_orchestrator._build_prompt(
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


def test_engine_delete_session_stops_chat_before_removing_session(
    tmp_path: Path,
) -> None:
    orchestrator = _RecordingChatOrchestrator()
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        chat_orchestrator=orchestrator,
    )
    session_id = engine.create_session("intent")

    deleted = engine.delete_session(session_id)

    assert deleted is True
    # 删除路径现在会前置 stop(等聊天落地)再走通用清理,stop 幂等地出现两次
    assert orchestrator.stop_calls and all(c == session_id for c in orchestrator.stop_calls)
    assert engine.get_session(session_id) is None


def test_engine_allocate_kb_citation_range_is_continuous_within_a_turn(
    tmp_path: Path,
) -> None:
    """一轮内多次 kb_search 调用的引用编号要连续递增、不重叠、不归零；
    `scoped_knowledge_bases` 每次进入（对应一次新的 engine._chat()/新 turn）
    要把计数器清零，重新从 1 开始。"""
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )
    session_id = engine.create_session("intent")

    # 同一轮内：第一次 kb_search 命中 2 条，第二次命中 3 条，编号接着继续。
    with engine.scoped_knowledge_bases(session_id, [1]):
        assert engine.allocate_kb_citation_range(session_id, 2) == 1
        assert engine.allocate_kb_citation_range(session_id, 3) == 3
        # 命中 0 条不消耗编号，不影响下一次调用的起始编号。
        assert engine.allocate_kb_citation_range(session_id, 0) == 6
        assert engine.allocate_kb_citation_range(session_id, 1) == 6

    # 新一轮（重新进入 scoped_knowledge_bases，无论是否带 kb_ids）要重新从 1 开始。
    with engine.scoped_knowledge_bases(session_id, None):
        assert engine.allocate_kb_citation_range(session_id, 2) == 1

    # resume=True 续跑同样对应新 turn_id/新前端消息，计数器照样清零，不延续上一轮。
    with engine.scoped_knowledge_bases(session_id, None, resume=True):
        assert engine.allocate_kb_citation_range(session_id, 1) == 1


def test_engine_scoped_knowledge_bases_resume_with_explicit_ids_updates_memory(
    tmp_path: Path,
) -> None:
    """回答 AskUserQuestion 续跑时如果显式又 @ 了别的库，"记住的"范围要跟着更新，
    不能只在这一轮生效——否则下一轮续跑又没提 @ 时会静默退回更早记住的范围。
    """
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )
    session_id = engine.create_session("intent")

    # 第一轮：新消息 @A。
    with engine.scoped_knowledge_bases(session_id, [1], resume=False):
        pass
    assert engine._last_kb_scopes[session_id] == [1]

    # 暂停后续跑：这次答案显式又 @ 了 B。
    with engine.scoped_knowledge_bases(session_id, [2], resume=True) as _:
        pass
    # 记住的范围要同步更新成 B，不能还停在 A。
    assert engine._last_kb_scopes[session_id] == [2]

    # 再次暂停续跑：这次答案没提任何 @，应该回退到刚更新的 B，而不是更早的 A。
    captured: list[int] | None = None

    def _capture() -> None:
        nonlocal captured
        captured = engine._resolve_session_kb_scope(session_id)

    with engine.scoped_knowledge_bases(session_id, None, resume=True):
        _capture()
    assert captured == [2]


def test_engine_delete_session_clears_retained_kb_scopes(tmp_path: Path) -> None:
    """删掉会话要把 _active_kb_scopes/_last_kb_scopes 里这个 session 的残留一起清掉，
    否则「用过 @知识库 -> 删会话」反复发生会让这两个进程级字典无限堆 dead session id。
    """
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )
    session_id = engine.create_session("intent")
    engine._active_kb_scopes[session_id] = [1, 2]
    engine._last_kb_scopes[session_id] = [1, 2]
    engine._kb_citation_counters[session_id] = 5

    deleted = engine.delete_session(session_id)

    assert deleted is True
    assert session_id not in engine._active_kb_scopes
    assert session_id not in engine._last_kb_scopes
    assert session_id not in engine._kb_citation_counters


@pytest.mark.asyncio
async def test_engine_background_completion_triggers_chat_when_idle(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )
    session_id = engine.create_session("intent")
    handler = _RecordingEventHandler()
    engine._session_event_handlers[session_id] = handler
    calls: list[tuple[str, str, Any]] = []

    async def fake_chat(
        session_id_arg: str,
        message: Any,
        *,
        event_handler: Any = None,
        **kwargs: Any,
    ) -> ChatResult:
        del kwargs
        calls.append((session_id_arg, str(message), event_handler))
        return ChatResult(
            output="ok", status="completed", duration_ms=0, mode="executing"
        )

    monkeypatch.setattr(engine, "chat", fake_chat)
    monkeypatch.setattr(
        engine, "take_pending_session_title", lambda session_id_arg: None
    )
    monkeypatch.setattr(
        engine,
        "take_pending_memory_extraction",
        lambda session_id_arg, **kwargs: None,
    )

    async def _noop_finalize(session_id_arg: str, pending: Any) -> str | None:
        del session_id_arg, pending
        return None

    monkeypatch.setattr(engine, "finalize_pending_session_title", _noop_finalize)
    monkeypatch.setattr(engine, "finalize_pending_memory_extraction", _noop_finalize)

    # The wake path deliberately reads the pending list from the registry and
    # marks it delivered, rather than composing its own message from the
    # callback payload. Two independent producers meant one completion produced
    # two notifications in the history.
    marked: list[str] = []
    monkeypatch.setattr(
        engine,
        "_get_bg_manager",
        lambda _sid: SimpleNamespace(
            take_agent_notifications=lambda: [
                {
                    "id": "task-1",
                    "status": "succeeded",
                    "exit_code": 0,
                    "description": "长任务",
                    "command": "sleep 20",
                }
            ],
            mark_notified=marked.append,
        ),
    )

    engine._on_background_task_completed(session_id, {"id": "task-1"})

    await asyncio.sleep(0)

    assert len(calls) == 1
    called_session, message, called_handler = calls[0]
    assert called_session == session_id
    assert called_handler is handler
    assert "task-1" in message
    assert "长任务" in message
    assert "succeeded" in message
    # Marked delivered here, so the agent loop will not append it a second time.
    assert marked == ["task-1"]


@pytest.mark.asyncio
async def test_engine_background_completion_respects_memory_review_gate(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )
    session_id = engine.create_session("intent")
    memory_calls: list[str] = []
    finalized: list[dict[str, str] | None] = []

    async def fake_chat(*args: Any, **kwargs: Any) -> ChatResult:
        del args, kwargs
        return ChatResult(
            output="ok", status="completed", duration_ms=0, mode="executing"
        )

    def fake_take_memory(session_id_arg: str) -> dict[str, str]:
        memory_calls.append(session_id_arg)
        return {"ok": "yes"}

    async def _noop_title(session_id_arg: str, pending: Any) -> str | None:
        del session_id_arg, pending
        return None

    async def fake_finalize_memory(
        session_id_arg: str, pending: dict[str, str] | None
    ) -> None:
        del session_id_arg
        finalized.append(pending)

    monkeypatch.setattr(engine, "chat", fake_chat)
    monkeypatch.setattr(
        engine, "take_pending_session_title", lambda session_id_arg: None
    )
    monkeypatch.setattr(engine, "take_pending_memory_extraction", fake_take_memory)
    monkeypatch.setattr(engine, "finalize_pending_session_title", _noop_title)
    monkeypatch.setattr(
        engine, "finalize_pending_memory_extraction", fake_finalize_memory
    )
    monkeypatch.setattr(
        engine,
        "_get_bg_manager",
        lambda _sid: SimpleNamespace(
            take_agent_notifications=lambda: [
                {"id": "task-1", "status": "succeeded", "command": "sleep 20"}
            ],
            mark_notified=lambda _task_id: None,
        ),
    )

    engine._on_background_task_completed(session_id, {"id": "task-1"})

    await engine._background_wakeup_tasks[session_id]

    assert memory_calls == [session_id]
    assert finalized == [{"ok": "yes"}]


@pytest.mark.asyncio
async def test_engine_background_completion_does_not_trigger_chat_when_running(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
    )
    session_id = engine.create_session("intent")
    calls: list[Any] = []

    async def fake_chat(*args: Any, **kwargs: Any) -> ChatResult:
        calls.append((args, kwargs))
        return ChatResult(
            output="ok", status="completed", duration_ms=0, mode="executing"
        )

    monkeypatch.setattr(engine, "chat", fake_chat)

    running_task = asyncio.create_task(asyncio.sleep(60))
    engine.chat_orchestrator.running_tasks[session_id] = running_task
    try:
        engine._on_background_task_completed(
            session_id,
            {
                "id": "task-1",
                "task_id": "task-1",
                "status": "done",
                "command": "sleep 20",
            },
        )

        await asyncio.sleep(0)

        assert calls == []
    finally:
        running_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await running_task
        engine.chat_orchestrator.running_tasks.pop(session_id, None)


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
    assert {item["skill_id"] for item in engine.list_skills()} == {
        "finance/close",
        *builtin_ids,
    }
    assert engine.search_skills("月结")[0]["skill_id"] == "finance/close"
