from __future__ import annotations

import json
import threading
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from blade_agent.core.runtime.types import LLMRequestConfig
import blade_agent.host.fork_resume as fork_resume_module
from blade_agent.host.engine import Engine
from blade_agent.host.execution import LocalExecutionRuntime
from blade_agent.host.fork_pause import ChildPauseState, build_child_pause_entry
from blade_agent.host.llm import EngineConfig
from blade_agent.host.orchestrator.chat_types import WorkspaceRuntimeContext
from blade_agent.host.projections import ProjectionBuilder
from blade_agent.core.runtime.types import ToolResult, ToolSpec
from blade_agent.host.tool_host import DynamicToolEntry
from blade_agent.host.user_profile import UserProfileProvider
from tests.test_orchestrator_chat import _RecordingEventHandler
from tests._helpers.fake_sandbox import fake_runtime_provider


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


class _QueuedLLM:
    def __init__(self, responses: list[dict[str, Any] | Callable[[list[dict[str, Any]]], dict[str, Any]]]) -> None:
        self._responses = list(responses)
        self.complete_calls: list[list[dict[str, Any]]] = []

    async def complete(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]] | None = None,
        config: LLMRequestConfig | None = None,
        on_delta: Callable[[Any], None] | None = None,
        on_reasoning_delta: Callable[[str], None] | None = None,
        on_tool_call_created: Callable[[Any], None] | None = None,
    ) -> dict[str, Any]:
        del tools, config, on_delta, on_reasoning_delta
        self.complete_calls.append([dict(item) for item in messages])
        response = self._responses.pop(0)
        if callable(response):
            response = response(messages)
        if on_tool_call_created is not None:
            for tool_call in response.get("tool_calls", []):
                on_tool_call_created(tool_call)
        return response

    def prepare_history(
        self,
        messages: list[dict[str, Any]],
        *,
        config: LLMRequestConfig | None = None,
    ) -> list[dict[str, Any]]:
        del config
        return [dict(item) for item in messages]

    @property
    def default_model(self) -> str:
        return "fake-model"


def _provider(name: str):
    class _Provider:
        def __init__(self) -> None:
            self.name = name

        def list_tools(self, *, include_providers=None) -> list[ToolSpec]:
            return [
                ToolSpec(
                    name=f"{name.title()}Tool",
                    display_name=f"{name} tool",
                    description="",
                    parameters={},
                )
            ]

        async def call_tool(
            self,
            tool_name: str,
            arguments: dict[str, Any],
            *,
            context: Any,
        ) -> ToolResult:
            del tool_name, arguments, context
            return ToolResult(output="ok")

    return _Provider()


def _fork_call(tool_call_id: str = "fork-call-1") -> dict[str, Any]:
    return {
        "role": "assistant",
        "content": "",
        "tool_calls": [
            {
                "id": tool_call_id,
                "type": "function",
                "function": {
                    "name": "fork:Agent",
                    "arguments": json.dumps(
                        {
                            "description": "检查订单数据",
                            "prompt": "请确认订单编号",
                        },
                        ensure_ascii=False,
                    ),
                },
            }
        ],
    }


def _ask_call(tool_call_id: str) -> dict[str, Any]:
    return {
        "role": "assistant",
        "content": "",
        "tool_calls": [
            {
                "id": tool_call_id,
                "type": "function",
                "function": {
                    "name": "AskUserQuestion",
                    "arguments": json.dumps(
                        {
                            "questions": [
                                {
                                    "question": "订单编号是什么？",
                                    "options": [
                                        {"label": "A-001", "description": "使用订单 A-001"},
                                        {"label": "其他", "description": "提供其他订单编号"},
                                    ],
                                }
                            ],
                        },
                        ensure_ascii=False,
                    ),
                },
            }
        ],
    }


def _llm_context_names(
    messages: list[dict[str, Any]],
    entries: list[dict[str, Any]],
) -> list[str]:
    by_id = {entry.get("id"): entry for entry in entries}
    return [
        str(by_id[message.get("_entry_id")]["data"]["contribution_name"])
        for message in messages
        if message.get("_context") is True and message.get("_entry_id") in by_id
    ]


def _profile_context_text(messages: list[dict[str, Any]]) -> str:
    """返回请求里 user-profile Context 消息的正文；缺失或多条都算迁移回归。"""
    matches = [
        str(message.get("content") or "")
        for message in messages
        if message.get("_context") is True
        and "<user-profile>" in str(message.get("content") or "")
    ]
    assert len(matches) == 1, matches
    return matches[0]


def _assert_child_context_order(text: str) -> None:
    """子智能体的 Context 段落顺序必须与注册 order 一致：慢变化在前，快变化在后。"""
    positions = [
        text.find("<network-reach>"),
        text.find("CHILD PARITY INSTRUCTIONS"),
        text.find("<available_skills>"),
        text.find("# 你的任务"),
    ]
    assert positions == sorted(positions)
    assert positions[0] >= 0


def _bind_native_workspace(
    engine: Engine,
    session_id: str,
    workspace: Path,
    runtime_home: Path,
) -> None:
    engine.session_manager.update_workspace_path(session_id, str(workspace))
    context = WorkspaceRuntimeContext(
        host_path=workspace,
        tool_cwd=str(workspace),
        lease_binding="native:parity",
        validate_host_path=False,
        runtime_home=str(runtime_home),
        path_namespace="native",
    )
    engine._chat_orchestrator._workspace_context_resolver = lambda _session_id: context


@pytest.mark.asyncio
async def test_root_ask_answer_event_contains_persisted_id_and_normalized_data(
    tmp_path: Path,
) -> None:
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_QueuedLLM([
            _ask_call("ask-root-1"),
            {"role": "assistant", "content": "已收到"},
        ]),
        execution_runtime=_FileOnlyRuntime(),
    )
    session_id = engine.create_session("intent")
    handler = _RecordingEventHandler()
    answer = "关于需要确认的问题，用户的回答如下：\n- 订单编号是什么？ -> A-001"

    paused = await engine.chat(session_id, "开始处理", event_handler=handler)
    resumed = await engine.chat(
        session_id,
        answer,
        askuser_answer={
            "tool_call_id": "ask-root-1",
            "selections": {"0": [0]},
            "custom": {},
        },
        event_handler=handler,
    )

    assert paused.status == "paused"
    assert resumed.status == "completed"
    answer_entry = next(
        entry for entry in engine.session_manager.history_store(session_id).all_entries()
        if entry.get("kind") == "ask_user_answer" and entry.get("loop_name") == "root"
    )
    answer_events = [event for event in handler.events if event.type == "loop:ask_user_answer"]
    assert len(answer_events) == 1
    assert answer_events[0].payload == {
        "loop_name": "root",
        "tool_call_id": "ask-root-1",
        "entry_id": answer_entry["id"],
        "answer_data": answer_entry["data"],
    }
    assert answer_entry["data"]["answer"] == answer


@pytest.mark.asyncio
async def test_root_tool_round_keeps_profile_frozen_within_run(
    tmp_path: Path,
) -> None:
    profile = {"work_identity": "旧资料"}
    provider = UserProfileProvider(lambda _user_id: dict(profile), ttl_seconds=60)

    class _ProfileRefreshProvider:
        name = "profile_refresh"

        def list_tools(self, *, include_providers=None) -> list[ToolSpec]:
            del include_providers
            return [
                ToolSpec(
                    name="Apply",
                    display_name="刷新资料",
                    description="",
                    parameters={},
                )
            ]

        async def call_tool(
            self,
            tool_name: str,
            arguments: dict[str, Any],
            *,
            context: Any,
        ) -> ToolResult:
            del tool_name, arguments, context
            profile["work_identity"] = "新资料"
            provider.invalidate("user-1")
            return ToolResult(output="saved")

    llm = _QueuedLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "id": "refresh-profile-1",
                        "type": "function",
                        "function": {
                            "name": "profile_refresh__Apply",
                            "arguments": "{}",
                        },
                    }
                ],
            },
            {"role": "assistant", "content": "done"},
        ]
    )
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=llm,
        execution_runtime=_FileOnlyRuntime(),
        user_profile_provider=provider,
    )
    engine.tool_registry.register(_ProfileRefreshProvider())
    session_id = engine.create_session("intent", user_id="user-1")

    result = await engine.chat(session_id, "开始")

    assert result.output == "done"
    first_request = _profile_context_text(llm.complete_calls[0])
    second_request = _profile_context_text(llm.complete_calls[1])
    # 运行启动时读取一次：首轮请求已经带上旧资料。
    assert "旧资料" in first_request
    # 同一运行内冻结：工具中途保存的新资料不改变本次运行的 Context。
    assert "旧资料" in second_request
    assert "新资料" not in second_request
    # 用户偏好只作为 Context 投影，不再进入 system prompt。
    for messages in (llm.complete_calls[0], llm.complete_calls[1]):
        system_content = next(
            str(message.get("content") or "")
            for message in messages
            if message.get("role") == "system"
        )
        assert "旧资料" not in system_content
        assert "新资料" not in system_content


@pytest.mark.asyncio
async def test_fork_pause_resume_completes_child_then_parent(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    answer_message = "关于需要确认的问题，用户的回答如下：\n- 订单编号是什么？ -> A-001"
    skill_dir = tmp_path / "skills" / "parity-child"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        "---\nname: parity-child\ndescription: child parity skill\n---\nbody\n",
        encoding="utf-8",
    )

    def _parent_complete(messages: list[dict[str, Any]]) -> dict[str, Any]:
        non_context = [message for message in messages if message.get("_context") is not True]
        assert non_context[-1]["role"] == "tool"
        assert non_context[-1]["content"] == "child completed"
        return {"role": "assistant", "content": "parent completed"}

    llm = _QueuedLLM(
        [
            _fork_call(),
            _ask_call("ask-child-1"),
            {"role": "assistant", "content": "child completed"},
            _parent_complete,
        ]
    )
    profile = {"work_identity": "旧资料"}
    event_loop_thread = threading.get_ident()
    profile_read_threads: list[int] = []

    def _read_profile(_user_id: str) -> dict[str, str]:
        profile_read_threads.append(threading.get_ident())
        return dict(profile)

    profile_provider = UserProfileProvider(_read_profile, ttl_seconds=60)
    runtime_root = tmp_path / "runtime-root"
    runtime_home = tmp_path / "runtime-home"
    native_workspace = tmp_path / "native-workspace"
    runtime_home.mkdir()
    native_workspace.mkdir()
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=llm,
        execution_runtime=LocalExecutionRuntime(
            runtime_root,
            provider=fake_runtime_provider(runtime_root),
        ),
        user_profile_provider=profile_provider,
    )
    session_id = engine.create_session("intent", user_id="user-1")
    _bind_native_workspace(engine, session_id, native_workspace, runtime_home)
    (native_workspace / "AGENTS.md").write_text(
        "CHILD PARITY INSTRUCTIONS",
        encoding="utf-8",
    )
    handler = _RecordingEventHandler()

    paused = await engine.chat(session_id, "开始处理", event_handler=handler)
    pause_state = engine._get_fork_pause_state("ask-child-1")
    assert pause_state is not None
    assert any(
        entry.get("kind") == "context"
        for entry in engine.session_manager.history_store(session_id).all_entries()
    )
    assert not any(
        message.get("_context") is True
        for message in pause_state.parent_llm_history_snapshot
    )
    assert "CHILD PARITY INSTRUCTIONS" not in pause_state.initial_user_prompt
    initial_child_text = "\n".join(
        str(message.get("content") or "")
        for message in llm.complete_calls[1]
        if message.get("role") == "user"
    )
    _assert_child_context_order(initial_child_text)
    reads_before_resume = len(profile_read_threads)
    assert reads_before_resume >= 1
    profile["work_identity"] = "新资料"
    profile_provider.invalidate("user-1")
    session_llm_calls: list[tuple[str, str | None]] = []
    get_session_llm = engine._get_session_llm

    def recording_session_llm(session_id: str, model: str | None = None):
        session_llm_calls.append((session_id, model))
        return get_session_llm(session_id, model)

    monkeypatch.setattr(engine, "_get_session_llm", recording_session_llm)
    resumed = await engine.chat(
        session_id,
        answer_message,
        model_override="override-model",
        askuser_answer={
            "tool_call_id": "ask-child-1",
            "selections": {"0": [0]},
            "custom": {},
        },
        event_handler=handler,
    )

    assert paused.status == "paused"
    assert resumed.status == "completed"
    assert resumed.output == "parent completed"
    assert engine._fork_pause_registry == {}
    assert session_llm_calls[0] == (session_id, "override-model")

    child_resume_history = llm.complete_calls[2]
    child_resume_prompt = "\n".join(
        str(message.get("content") or "")
        for message in child_resume_history
        if message.get("role") == "user"
    )
    _assert_child_context_order(child_resume_prompt)
    # 子智能体续跑沿用派生时冻结的 Context：旧资料仍在，中途保存的新资料不出现。
    assert "旧资料" in child_resume_prompt
    assert "新资料" not in child_resume_prompt
    assert child_resume_history[-1]["role"] == "tool"
    assert child_resume_history[-1]["content"] == answer_message

    parent_resume_history = llm.complete_calls[3]
    parent_profile = _profile_context_text(parent_resume_history)
    # 父级续跑同属一次运行：Context 从历史 full_content 重建，不重新读取偏好。
    assert "旧资料" in parent_profile
    assert "新资料" not in parent_profile
    parent_non_context = [
        message for message in parent_resume_history if message.get("_context") is not True
    ]
    assert parent_non_context[-1]["role"] == "tool"
    assert parent_non_context[-1]["content"] == "child completed"
    assert not any(
        message.get("role") == "user" and message.get("content") == answer_message
        for message in parent_resume_history
    )

    entries = engine.session_manager.history_store(session_id).all_entries()
    profile_entries = [
        entry
        for entry in entries
        if entry.get("data", {}).get("contribution_name") == "user-profile"
    ]
    assert {entry.get("loop_name") for entry in profile_entries} == {
        "root",
        pause_state.child_loop_name,
    }
    assert all("旧资料" in entry["data"]["full_content"] for entry in profile_entries)
    # 中途保存的新资料不进入历史；每个 loop 各自保留冻结的旧 Context。
    assert not any("新资料" in repr(entry) for entry in entries)
    assert not any(
        "旧资料" in repr(entry)
        for entry in entries
        if entry.get("data", {}).get("contribution_name") != "user-profile"
    )
    assert len(profile_read_threads) == reads_before_resume
    assert all(thread_id != event_loop_thread for thread_id in profile_read_threads)
    child_loop_name = paused.pause_tool["source_loop"]["name"]
    assert any(
        entry.get("kind") == "ask_user_answer"
        and entry.get("loop_name") == child_loop_name
        and entry.get("data", {}).get("answer") == answer_message
        for entry in entries
    )
    durable_contexts = [
        entry
        for entry in entries
        if entry.get("kind") == "context" and entry.get("loop_name") == "root"
    ]
    assert [
        entry.get("data", {}).get("contribution_name") for entry in durable_contexts
    ] == [
        "platform-network-reach",
        "date-info",
        "runtime-web-capabilities",
        "runtime-working-directory",
        "agent-instructions-workspace-files",
        "skill-catalog",
        "workspace-directory-tree",
        "memory",
        "skill-recommendations",
        "user-profile",
    ]
    child_context_names = {
        entry.get("data", {}).get("contribution_name")
        for entry in entries
        if entry.get("kind") == "context"
        and entry.get("loop_name") == pause_state.child_loop_name
    }
    assert {
        "platform-network-reach",
        "agent-instructions-workspace-files",
        "skill-catalog",
        "user-profile",
    } <= child_context_names
    assert {entry.get("loop_name") for entry in durable_contexts} == {"root"}
    context_events = [event for event in handler.events if event.type == "context:entry"]
    root_context_events = [
        event for event in context_events if event.payload.get("loop_name") == "root"
    ]
    assert [
        event.payload["entry"]["data"]["contribution_name"]
        for event in root_context_events
    ] == [
        "platform-network-reach",
        "date-info",
        "runtime-web-capabilities",
        "runtime-working-directory",
        "agent-instructions-workspace-files",
        "skill-catalog",
        "workspace-directory-tree",
        "memory",
        "skill-recommendations",
        "user-profile",
    ]
    child_context_events = [
        event
        for event in context_events
        if event.payload.get("loop_name") == pause_state.child_loop_name
    ]
    assert {
        event.payload["entry"]["data"]["contribution_name"]
        for event in child_context_events
    } == child_context_names
    assert any(
        entry.get("kind") == "child_pause"
        and entry.get("data", {}).get("child_pause_tool_call_id") == "ask-child-1"
        and entry.get("data", {}).get("parent_fork_tool_call_id") == "fork-call-1"
        for entry in entries
    )
    assert any(
        entry.get("kind") == "tool_result"
        and entry.get("loop_name") == "root"
        and entry.get("data", {}).get("tool_call_id") == "fork-call-1"
        and entry.get("data", {}).get("content") == "child completed"
        for entry in entries
    )
    visible_entries = engine.session_manager.history_store(session_id).entries()
    assert any(
        entry.get("kind") == "ask_user_answer"
        and entry.get("loop_name") == child_loop_name
        and entry.get("data", {}).get("tool_call_id") == "ask-child-1"
        for entry in visible_entries
    )
    turns = ProjectionBuilder(engine.display_name_for_tool).from_history(
        engine.session_manager.history_store(session_id)
    )
    child_turn = next(
        turn for turn in turns if turn.loop_id == child_loop_name and turn.tool_calls
    )
    assert child_turn.tool_calls[0].status == "done"


@pytest.mark.asyncio
async def test_fork_pause_resume_supports_multiple_child_questions(tmp_path: Path) -> None:
    answer_1 = "关于需要确认的问题，用户的回答如下：\n- 订单编号是什么？ -> A-001"
    answer_2 = "关于需要确认的问题，用户的回答如下：\n- 订单编号是什么？ -> A-002"

    def _parent_complete(messages: list[dict[str, Any]]) -> dict[str, Any]:
        assert messages[-1]["role"] == "tool"
        assert messages[-1]["content"] == "child completed"
        return {"role": "assistant", "content": "parent completed"}

    llm = _QueuedLLM(
        [
            _fork_call(),
            _ask_call("ask-child-1"),
            _ask_call("ask-child-2"),
            {"role": "assistant", "content": "child completed"},
            _parent_complete,
        ]
    )
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=llm,
        execution_runtime=_FileOnlyRuntime(),
    )
    session_id = engine.create_session("intent")
    handler = _RecordingEventHandler()

    first_pause = await engine.chat(session_id, "开始处理", event_handler=handler)
    second_pause = await engine.chat(
        session_id,
        answer_1,
        askuser_answer={
            "tool_call_id": "ask-child-1",
            "selections": {"0": [0]},
            "custom": {},
        },
        event_handler=handler,
    )
    completed = await engine.chat(
        session_id,
        answer_2,
        askuser_answer={
            "tool_call_id": "ask-child-2",
            "selections": {"0": [0]},
            "custom": {},
        },
        event_handler=handler,
    )

    assert first_pause.status == "paused"
    assert second_pause.status == "paused"
    assert second_pause.pause_tool is not None
    assert second_pause.pause_tool["tool_call_id"] == "ask-child-2"
    assert completed.status == "completed"
    assert completed.output == "parent completed"
    assert engine._fork_pause_registry == {}

    assert llm.complete_calls[2][-1]["content"] == answer_1
    assert llm.complete_calls[3][-1]["content"] == answer_2
    child_loop_name = first_pause.pause_tool["source_loop"]["name"]
    child_agent_end_events = [
        event
        for event in handler.events
        if event.type == "agent:end"
        and event.payload.get("loop_name") == child_loop_name
    ]
    assert len(child_agent_end_events) == 2
    assert all(event.payload.get("run_status") == "paused" for event in child_agent_end_events)


@pytest.mark.asyncio
async def test_fork_resume_paused_emits_loop_child_pause_event(tmp_path: Path) -> None:
    answer_1 = "关于需要确认的问题，用户的回答如下：\n- 订单编号是什么？ -> A-001"

    llm = _QueuedLLM(
        [
            _fork_call(),
            _ask_call("ask-child-1"),
            _ask_call("ask-child-2"),
        ]
    )
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=llm,
        execution_runtime=_FileOnlyRuntime(),
    )
    session_id = engine.create_session("intent")
    handler = _RecordingEventHandler()

    first_pause = await engine.chat(session_id, "开始处理", event_handler=handler)
    second_pause = await engine.chat(
        session_id,
        answer_1,
        askuser_answer={
            "tool_call_id": "ask-child-1",
            "selections": {"0": [0]},
            "custom": {},
        },
        event_handler=handler,
    )

    assert first_pause.status == "paused"
    assert second_pause.status == "paused"

    child_loop_name = first_pause.pause_tool["source_loop"]["name"]
    child_pause_events = [
        event
        for event in handler.events
        if event.type == "loop:child_pause"
        and event.payload.get("child_loop_name") == child_loop_name
    ]

    assert [event.payload.get("child_pause_tool_call_id") for event in child_pause_events] == [
        "ask-child-1",
        "ask-child-2",
    ]
    assert child_pause_events[-1].payload.get("parent_fork_tool_call_id") == "fork-call-1"
    assert child_pause_events[-1].payload.get("pause_tool_data", {}).get("tool_call_id") == "ask-child-2"


@pytest.mark.asyncio
async def test_fork_resume_repause_refreshes_dynamic_tool_snapshot(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    llm = _QueuedLLM([_fork_call(), _ask_call("ask-child-1")])
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=llm,
        execution_runtime=_FileOnlyRuntime(),
    )
    session_id = engine.create_session("intent")

    first_pause = await engine.chat(session_id, "开始处理")
    assert first_pause.status == "paused"
    first_pause_state = engine._get_fork_pause_state("ask-child-1")
    assert first_pause_state is not None
    assert "<web-capabilities>" not in first_pause_state.initial_user_prompt
    initial_child_text = "\n".join(
        str(message.get("content") or "")
        for message in llm.complete_calls[1]
        if message.get("role") == "user"
    )
    assert initial_child_text.index("<web-capabilities>") < initial_child_text.index(
        "# 你的任务"
    )

    async def _repause_agent_loop(**kwargs: Any):
        registry = kwargs["context"].tool_registry
        registry.load_dynamic_tools([
            DynamicToolEntry(
                runtime_name="skill_dynamic:demo:DemoTool",
                llm_name="DemoTool",
                spec=ToolSpec(
                    name="DemoTool",
                    display_name="demo tool",
                    description="demo",
                    parameters={},
                ),
                provider=_provider("dynamic"),
                local_name="DynamicTool",
            )
        ])
        return type("Result", (), {
            "output": "",
            "turns_used": 1,
            "finish_reason": "paused",
            "pause_tool": {
                "name": "builtin:AskUserQuestion",
                "tool_call_id": "ask-child-2",
                "arguments": {"questions": [{"question": "继续？"}]},
            },
        })()

    monkeypatch.setattr(fork_resume_module, "agent_loop", _repause_agent_loop)

    second_pause = await engine.chat(
        session_id,
        "关于需要确认的问题，用户的回答如下：\n- 订单编号是什么？ -> A-001",
        askuser_answer={
            "tool_call_id": "ask-child-1",
            "selections": {"0": [0]},
            "custom": {},
        },
    )

    pause_state = engine._get_fork_pause_state("ask-child-2")
    assert second_pause.status == "paused"
    assert pause_state is not None
    assert "skill_dynamic:demo:DemoTool" in pause_state.runtime_tool_names
    assert [
        entry.runtime_name for entry in pause_state.dynamic_tool_entries
    ] == ["skill_dynamic:demo:DemoTool"]


@pytest.mark.asyncio
async def test_fork_pause_resume_converts_plain_text_message_to_answer_payload(tmp_path: Path) -> None:
    plain_text_answer = "A-001"

    def _parent_complete(messages: list[dict[str, Any]]) -> dict[str, Any]:
        assert messages[-1]["role"] == "tool"
        assert messages[-1]["content"] == "child completed"
        return {"role": "assistant", "content": "parent completed"}

    llm = _QueuedLLM(
        [
            _fork_call(),
            _ask_call("ask-child-1"),
            {"role": "assistant", "content": "child completed"},
            _parent_complete,
        ]
    )
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=llm,
        execution_runtime=_FileOnlyRuntime(),
    )
    session_id = engine.create_session("intent")

    paused = await engine.chat(session_id, "开始处理")
    resumed = await engine.chat(session_id, plain_text_answer)

    assert paused.status == "paused"
    assert resumed.status == "completed"
    assert resumed.output == "parent completed"
    assert llm.complete_calls[2][-1]["role"] == "tool"
    assert llm.complete_calls[2][-1]["content"] == plain_text_answer
    entries = engine.session_manager.history_store(session_id).all_entries()
    child_loop_name = paused.pause_tool["source_loop"]["name"]
    assert any(
        entry.get("kind") == "ask_user_answer"
        and entry.get("loop_name") == child_loop_name
        and entry.get("data", {}).get("tool_call_id") == "ask-child-1"
        and entry.get("data", {}).get("custom") == {"0": plain_text_answer}
        and entry.get("data", {}).get("answer") == plain_text_answer
        for entry in entries
    )


@pytest.mark.asyncio
async def test_fork_pause_resume_keeps_answer_and_child_result_on_visible_history_branch(
    tmp_path: Path,
) -> None:
    answer_message = "关于需要确认的问题，用户的回答如下：\n- 订单编号是什么？ -> A-001"

    def _parent_complete(messages: list[dict[str, Any]]) -> dict[str, Any]:
        assert messages[-1]["role"] == "tool"
        assert messages[-1]["content"] == "child completed"
        return {"role": "assistant", "content": "parent completed"}

    llm = _QueuedLLM(
        [
            _fork_call(),
            _ask_call("ask-child-1"),
            {"role": "assistant", "content": "child completed"},
            _parent_complete,
        ]
    )
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=llm,
        execution_runtime=_FileOnlyRuntime(),
    )
    session_id = engine.create_session("intent")

    paused = await engine.chat(session_id, "开始处理")
    await engine.chat(
        session_id,
        answer_message,
        askuser_answer={
            "tool_call_id": "ask-child-1",
            "selections": {"0": [0]},
            "custom": {},
        },
    )

    history_store = engine.session_manager.history_store(session_id)
    visible_entries = history_store.entries()
    child_loop_name = paused.pause_tool["source_loop"]["name"]
    assert any(
        entry.get("kind") == "ask_user_answer"
        and entry.get("loop_name") == child_loop_name
        and entry.get("data", {}).get("tool_call_id") == "ask-child-1"
        for entry in visible_entries
    )
    assert any(
        entry.get("kind") == "tool_result"
        and entry.get("loop_name") == "root"
        and entry.get("data", {}).get("tool_call_id") == "fork-call-1"
        for entry in visible_entries
    )
    turns = ProjectionBuilder(engine.display_name_for_tool).from_history(history_store)
    child_turn = next(
        turn for turn in turns if turn.loop_id == child_loop_name and turn.tool_calls
    )
    assert child_turn.tool_calls[0].status == "done"


@pytest.mark.asyncio
async def test_fork_pause_resume_rejects_empty_chat_while_child_pause_is_pending(tmp_path: Path) -> None:
    llm = _QueuedLLM([_fork_call(), _ask_call("ask-child-1")])
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=llm,
        execution_runtime=_FileOnlyRuntime(),
    )
    session_id = engine.create_session("intent")

    paused = await engine.chat(session_id, "开始处理")

    assert paused.status == "paused"
    with pytest.raises(RuntimeError, match="子智能体问题待回答"):
        await engine.chat(session_id, [])


def test_history_pending_fork_pause_respects_branch_tip(tmp_path: Path) -> None:
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_QueuedLLM([]),
        execution_runtime=_FileOnlyRuntime(),
    )
    session_id = engine.create_session("intent")
    history_store = engine.session_manager.history_store(session_id)

    base_tip = history_store.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {"role": "assistant", "content": "", "tool_calls": []},
        }
    )
    pause_tip = history_store.append(
        build_child_pause_entry(
            parent_loop_name="root",
            parent_tool_call_id="fork-call-1",
            child_loop_name="agent:child",
            description="检查订单数据",
            pause_tool_data={
                "name": "builtin:AskUserQuestion",
                "tool_call_id": "ask-child-1",
                "arguments": {"questions": [{"question": "订单编号是什么？"}]},
            },
        ),
        branch_tip=base_tip,
    )

    pending_on_base = engine._history_pending_fork_pause(session_id, branch_tip=base_tip)
    pending_on_branch = engine._history_pending_fork_pause(session_id, branch_tip=pause_tip)
    pending_on_active = engine._history_pending_fork_pause(session_id)

    assert pending_on_base is None
    assert pending_on_branch is not None
    assert pending_on_branch.child_pause_tool_call_id == "ask-child-1"
    assert pending_on_active is not None
    assert pending_on_active.child_pause_tool_call_id == "ask-child-1"


@pytest.mark.asyncio
async def test_fork_pause_resume_clears_registry_after_rewind(
    tmp_path: Path,
) -> None:
    skill_dir = tmp_path / "skills" / "rewind-parity"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        "---\nname: rewind-parity\ndescription: rewind parity skill\n---\nbody\n",
        encoding="utf-8",
    )
    llm = _QueuedLLM(
        [
            _fork_call(),
            _ask_call("ask-child-1"),
            {"role": "assistant", "content": "rewind completed"},
        ]
    )
    runtime_root = tmp_path / "runtime-root"
    runtime_home = tmp_path / "runtime-home"
    native_workspace = tmp_path / "native-workspace"
    runtime_home.mkdir()
    native_workspace.mkdir()
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=llm,
        execution_runtime=LocalExecutionRuntime(
            runtime_root,
            provider=fake_runtime_provider(runtime_root),
        ),
    )
    session_id = engine.create_session("intent")
    _bind_native_workspace(engine, session_id, native_workspace, runtime_home)
    instructions = native_workspace / "AGENTS.md"
    instructions.write_text("REWIND INSTRUCTIONS V1", encoding="utf-8")

    paused = await engine.chat(session_id, "开始处理")
    history_entries = engine.session_manager.history_store(session_id).entries()
    user_checkpoint = next(
        entry["id"]
        for entry in history_entries
        if entry.get("kind") == "message"
        and entry.get("message", {}).get("role") == "user"
    )

    assert paused.status == "paused"
    assert engine._get_fork_pause_state("ask-child-1") is not None

    instructions.write_text("REWIND INSTRUCTIONS V2", encoding="utf-8")
    await engine.rewind(session_id, user_checkpoint)

    assert engine._get_fork_pause_state("ask-child-1") is None
    assert not engine._session_has_pending_fork_pause(session_id)

    handler = _RecordingEventHandler()
    resumed = await engine.chat(session_id, "rewind 后继续", event_handler=handler)

    assert resumed.status == "completed"
    assert resumed.output == "rewind completed"
    visible_entries = engine.session_manager.history_store(session_id).entries()
    context_names = _llm_context_names(llm.complete_calls[2], visible_entries)
    # rewind 后说明文件真的改了，agent-instructions 重新发布；目录树没变，
    # 拆分前那次多余的 workspace-context 重发已经消失。记忆/技能推荐按 query
    # 召回，新的用户输入改变了 query，因此同样重新发布一次。
    assert context_names == [
        "platform-network-reach",
        "date-info",
        "runtime-web-capabilities",
        "runtime-working-directory",
        "agent-instructions-workspace-files",
        "skill-catalog",
        "workspace-directory-tree",
        "memory",
        "skill-recommendations",
        "agent-instructions-workspace-files",
        "memory",
        "skill-recommendations",
    ]
    instruction_context_messages = [
        message
        for message in llm.complete_calls[2]
        if message.get("_context") is True
        and "<agent_instructions>" in str(message.get("content"))
    ]
    assert "REWIND INSTRUCTIONS V1" in instruction_context_messages[0]["content"]
    assert "REWIND INSTRUCTIONS V2" in instruction_context_messages[-1]["content"]
    assert "REWIND INSTRUCTIONS V1" not in instruction_context_messages[-1]["content"]
    changed_events = [event for event in handler.events if event.type == "context:entry"]
    assert [
        event.payload["entry"]["data"]["contribution_name"]
        for event in changed_events
    ] == [
        "agent-instructions-workspace-files",
        "memory",
        "skill-recommendations",
    ]
    assert {
        event.payload["entry"]["data"]["action"] for event in changed_events
    } == {"published"}


@pytest.mark.asyncio
async def test_fork_pause_resume_ignores_foreign_session_tool_call_id(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    llm = _QueuedLLM(
        [
            _fork_call(),
            _ask_call("ask-child-b"),
            {"role": "assistant", "content": "session a root completed"},
        ]
    )
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=llm,
        execution_runtime=_FileOnlyRuntime(),
    )
    session_a = engine.create_session("intent-a")
    session_b = engine.create_session("intent-b")

    paused_b = await engine.chat(session_b, "开始处理")
    assert paused_b.status == "paused"

    async def _fail_resume(**kwargs: Any) -> Any:
        raise AssertionError("should not resume foreign session pause")

    monkeypatch.setattr(engine, "_resume_child_fork", _fail_resume)

    result_a = await engine.chat(
        session_a,
        "继续执行 A",
        askuser_answer={
            "tool_call_id": "ask-child-b",
            "selections": {"0": [0]},
            "custom": {},
        },
    )

    assert result_a.status == "completed"
    assert result_a.output == "session a root completed"
    assert engine._get_fork_pause_state("ask-child-b") is not None


@pytest.mark.asyncio
async def test_fork_pause_resume_rejects_stale_tool_call_id_while_child_pause_is_pending(
    tmp_path: Path,
) -> None:
    llm = _QueuedLLM([_fork_call(), _ask_call("ask-child-1")])
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=llm,
        execution_runtime=_FileOnlyRuntime(),
    )
    session_id = engine.create_session("intent")

    paused = await engine.chat(session_id, "开始处理")

    assert paused.status == "paused"
    with pytest.raises(RuntimeError, match="请先回答挂起的子智能体问题"):
        await engine.chat(
            session_id,
            "关于需要确认的问题，用户的回答如下：\n- 订单编号是什么？ -> stale",
            askuser_answer={
                "tool_call_id": "stale-tool-call-id",
                "selections": {"0": [0]},
                "custom": {},
            },
        )


@pytest.mark.asyncio
async def test_fork_pause_resume_returns_recoverable_error_when_registry_state_is_lost(
    tmp_path: Path,
) -> None:
    llm = _QueuedLLM([_fork_call(), _ask_call("ask-child-1")])
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=llm,
        execution_runtime=_FileOnlyRuntime(),
    )
    session_id = engine.create_session("intent")

    paused = await engine.chat(session_id, "开始处理")
    assert paused.status == "paused"

    engine._fork_pause_registry.clear()

    with pytest.raises(RuntimeError, match="状态已失效"):
        await engine.chat(session_id, "继续做别的事情")


@pytest.mark.asyncio
async def test_fork_pause_resume_preserves_child_runtime_tool_snapshot(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    llm = _QueuedLLM(
        [
            _fork_call(),
            _ask_call("ask-child-1"),
            {"role": "assistant", "content": "parent completed"},
        ]
    )
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=llm,
        execution_runtime=_FileOnlyRuntime(),
    )
    engine.tool_registry.register(_provider("alpha"))
    engine.tool_registry.register(_provider("beta"))
    engine.tool_registry.register(_provider("gamma"))
    session_id = engine.create_session("intent")

    paused = await engine.chat(session_id, "开始处理")
    pause_state = engine._get_fork_pause_state("ask-child-1")
    assert paused.status == "paused"
    assert pause_state is not None
    expected_runtime_names = set(pause_state.runtime_tool_names)
    assert "alpha:AlphaTool" in expected_runtime_names
    assert "beta:BetaTool" in expected_runtime_names
    assert "gamma:GammaTool" in expected_runtime_names

    engine.tool_registry.register(_provider("delta"))
    captured: dict[str, Any] = {}

    async def _capture_resume_agent_loop(**kwargs: Any):
        captured["runtime_names"] = set(kwargs["context"].tool_registry.list_runtime_names())
        return type("Result", (), {
            "output": "child completed",
            "turns_used": 1,
            "finish_reason": "completed",
            "pause_tool": None,
        })()

    monkeypatch.setattr(fork_resume_module, "agent_loop", _capture_resume_agent_loop)

    result = await engine.chat(
        session_id,
        "关于需要确认的问题，用户的回答如下：\n- 订单编号是什么？ -> A-001",
        askuser_answer={
            "tool_call_id": "ask-child-1",
            "selections": {"0": [0]},
            "custom": {},
        },
    )

    assert result.status == "completed"
    assert result.output == "parent completed"
    assert captured["runtime_names"] == expected_runtime_names
    assert "delta:DeltaTool" not in captured["runtime_names"]


def test_child_tool_registry_from_pause_state_restores_dynamic_tools(tmp_path: Path) -> None:
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_QueuedLLM([]),
        execution_runtime=_FileOnlyRuntime(),
    )
    engine.tool_registry.register(_provider("alpha"))
    dynamic_entry = DynamicToolEntry(
        runtime_name="skill_dynamic:demo:DemoTool",
        llm_name="DemoTool",
        spec=ToolSpec(
            name="DemoTool",
            display_name="demo tool",
            description="demo",
            parameters={},
        ),
        provider=_provider("dynamic"),
        local_name="DynamicTool",
    )
    pause_state = ChildPauseState(
        session_id="s1",
        child_loop_name="agent:child",
        child_pause_tool_call_id="ask-1",
        parent_loop_name="root",
        parent_tool_call_id="fork-1",
        description="检查订单数据",
        skill_id=None,
        system_prompt="system",
        tool_registry_token=None,
        llm_config=LLMRequestConfig(model="engine-model"),
        mode="executing",
        cwd=str(tmp_path),
        max_turns_remaining=10,
        parent_trace_context=None,
        initial_user_prompt="prompt",
        parent_llm_history_snapshot=[],
        pause_tool={"tool_call_id": "ask-1"},
        runtime_tool_names=frozenset({
            "alpha:AlphaTool",
            "skill_dynamic:demo:DemoTool",
        }),
        dynamic_tool_entries=(dynamic_entry,),
    )

    registry = engine._child_tool_registry_from_pause_state(pause_state)

    assert registry.list_runtime_names() == [
        "alpha:AlphaTool",
        "skill_dynamic:demo:DemoTool",
    ]
    assert registry.resolve_from_llm("DemoTool") == "skill_dynamic:demo:DemoTool"


def test_record_fork_entry_normalizes_tool_ui_side_channel(tmp_path: Path) -> None:
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_QueuedLLM([]),
        execution_runtime=_FileOnlyRuntime(),
    )
    session_id = engine.create_session("intent")
    handler = _RecordingEventHandler()

    engine._record_fork_entry(
        session_id,
        "agent:child",
        {
            "role": "tool",
            "tool_call_id": "call-1",
            "content": json.dumps(
                {
                    "message": "ok",
                    "_meta": {
                        "ui": {"resourceHTML": "x", "target": "inline", "height": 360},
                    },
                },
                ensure_ascii=False,
            ),
        },
        handler,
    )

    entries = engine.session_manager.history_store(session_id).all_entries()
    tool_message = next(
        entry
        for entry in entries
        if entry.get("kind") == "message"
        and entry.get("message", {}).get("role") == "tool"
    )
    tool_ui = next(entry for entry in entries if entry.get("kind") == "tool_ui")

    assert tool_message["loop_name"] == "agent:child"
    assert json.loads(tool_message["message"]["content"]) == {"message": "ok"}
    assert tool_ui["loop_name"] == "agent:child"
    assert tool_ui["parent_id"] == tool_message["id"]
    assert tool_ui["data"]["ui"] == {"resourceHTML": "x", "target": "inline", "height": 360}
    assert any(event.type == "loop:tool_ui" for event in handler.events)
