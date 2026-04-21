from __future__ import annotations

import json
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from blade_agent.core.runtime.types import LLMRequestConfig
import blade_agent.host.fork_resume as fork_resume_module
from blade_agent.host.engine import Engine
from blade_agent.host.llm import EngineConfig
from blade_agent.core.runtime.types import ToolResult, ToolSpec
from tests.test_orchestrator_chat import _RecordingEventHandler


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

        def list_tools(self) -> list[ToolSpec]:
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
                            "questions": [{"question": "订单编号是什么？"}],
                        },
                        ensure_ascii=False,
                    ),
                },
            }
        ],
    }


@pytest.mark.asyncio
async def test_fork_pause_resume_completes_child_then_parent(tmp_path: Path) -> None:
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
    resumed = await engine.chat(
        session_id,
        answer_message,
        askuser_answer={
            "tool_call_id": "ask-child-1",
            "selections": {"0": [0]},
            "custom": {},
        },
    )

    assert paused.status == "paused"
    assert resumed.status == "completed"
    assert resumed.output == "parent completed"
    assert engine._fork_pause_registry == {}

    child_resume_history = llm.complete_calls[2]
    assert child_resume_history[-1]["role"] == "tool"
    assert child_resume_history[-1]["content"] == answer_message

    parent_resume_history = llm.complete_calls[3]
    assert parent_resume_history[-1]["role"] == "tool"
    assert parent_resume_history[-1]["content"] == "child completed"
    assert not any(
        message.get("role") == "user" and message.get("content") == answer_message
        for message in parent_resume_history
    )

    entries = engine.session_manager.history_store(session_id).all_entries()
    child_loop_name = paused.pause_tool["source_loop"]["name"]
    assert any(
        entry.get("kind") == "ask_user_answer"
        and entry.get("loop_name") == child_loop_name
        and entry.get("data", {}).get("answer") == answer_message
        for entry in entries
    )
    assert any(
        entry.get("kind") == "tool_result"
        and entry.get("loop_name") == "root"
        and entry.get("data", {}).get("tool_call_id") == "fork-call-1"
        and entry.get("data", {}).get("content") == "child completed"
        for entry in entries
    )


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


@pytest.mark.asyncio
async def test_fork_pause_resume_rejects_new_chat_while_child_pause_is_pending(tmp_path: Path) -> None:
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
        await engine.chat(session_id, "继续做别的事情")


@pytest.mark.asyncio
async def test_fork_pause_resume_clears_registry_after_rewind(
    tmp_path: Path,
) -> None:
    llm = _QueuedLLM(
        [
            _fork_call(),
            _ask_call("ask-child-1"),
            {"role": "assistant", "content": "rewind completed"},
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
    history_entries = engine.session_manager.history_store(session_id).entries()

    assert paused.status == "paused"
    assert engine._get_fork_pause_state("ask-child-1") is not None

    await engine.rewind(session_id, history_entries[0]["id"])

    assert engine._get_fork_pause_state("ask-child-1") is None
    assert not engine._session_has_pending_fork_pause(session_id)

    resumed = await engine.chat(session_id, "rewind 后继续")

    assert resumed.status == "completed"
    assert resumed.output == "rewind completed"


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
