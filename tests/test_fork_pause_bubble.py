from __future__ import annotations

import json
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from blade_agent.core.runtime.types import LLMRequestConfig
from blade_agent.host.engine import Engine
from blade_agent.host.llm import EngineConfig
from blade_agent.host.projections import ProjectionBuilder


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


class _ScriptedLLM:
    def __init__(self, responses: list[dict[str, Any]]) -> None:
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


@pytest.mark.asyncio
async def test_fork_pause_bubbles_child_askuser_and_registers_pause_state(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    llm = _ScriptedLLM(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "id": "fork-call-1",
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
            },
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "id": "ask-child-1",
                        "type": "function",
                        "function": {
                            "name": "AskUserQuestion",
                            "arguments": json.dumps(
                                {
                                    "questions": [
                                        {
                                            "question": "订单编号是什么？",
                                            "options": [
                                                {
                                                    "label": "A-001",
                                                    "description": "使用订单 A-001",
                                                },
                                                {
                                                    "label": "其他",
                                                    "description": "提供其他订单编号",
                                                },
                                            ],
                                        }
                                    ],
                                },
                                ensure_ascii=False,
                            ),
                        },
                    }
                ],
            },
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

    result = await engine.chat(session_id, "开始处理")

    assert result.status == "paused"
    assert result.finish_reason == "paused"
    assert result.pause_tool is not None
    assert result.pause_tool["tool_call_id"] == "ask-child-1"
    assert result.pause_tool["name"] == "builtin:AskUserQuestion"
    assert result.pause_tool["source_loop"]["description"] == "检查订单数据"
    child_loop_name = result.pause_tool["source_loop"]["name"]
    assert child_loop_name.startswith("agent:")

    pause_state = engine._get_fork_pause_state("ask-child-1")
    assert pause_state is not None
    assert len(engine._fork_pause_registry) == 1
    assert pause_state.session_id == session_id
    assert pause_state.child_loop_name == child_loop_name
    assert pause_state.parent_loop_name == "root"
    assert pause_state.parent_tool_call_id == "fork-call-1"
    assert pause_state.description == "检查订单数据"
    child_user_prompt = next(
        message["content"]
        for message in llm.complete_calls[1]
        if message.get("role") == "user" and "# 你的任务" in message["content"]
    )
    # Resume keeps the direct task message; Context is restored from child history.
    assert pause_state.initial_user_prompt == child_user_prompt
    assert "# 你的任务" in pause_state.initial_user_prompt
    assert "请确认订单编号" in pause_state.initial_user_prompt
    assert pause_state.pause_tool["tool_call_id"] == "ask-child-1"
    assert pause_state.max_turns_remaining > 0

    history_store = engine.session_manager.history_store(session_id)
    entries = history_store.all_entries()
    child_entries = [entry for entry in entries if entry.get("loop_name") == child_loop_name]
    assert [
        entry.get("kind") for entry in child_entries if entry.get("kind") == "message"
    ] == ["message", "message"]
    # 子运行区间以 run_timing 注解持久化，刷新后仍能恢复外层区间（#2581 A3）。
    run_timings = [
        entry for entry in child_entries if entry.get("kind") == "run_timing"
    ]
    assert len(run_timings) == 1
    assert run_timings[0]["data"]["scope"] == "subagent"
    assert run_timings[0]["data"]["duration_ms"] >= 0
    active_entries = history_store.entries(branch_tip=history_store.active_branch)
    assert any(
        entry.get("loop_name") == child_loop_name and entry.get("kind") == "message"
        for entry in active_entries
    )
    assert any(
        entry.get("kind") == "child_pause"
        and entry.get("loop_name") == "root"
        and entry.get("data", {}).get("child_pause_tool_call_id") == "ask-child-1"
        and entry.get("data", {}).get("parent_fork_tool_call_id") == "fork-call-1"
        for entry in entries
    )
    turns = ProjectionBuilder(engine.display_name_for_tool).from_history(history_store)
    assert any(
        turn.loop_id == child_loop_name
        and any(engine.display_name_for_tool(tool_call.tool_name) == "向用户提问" for tool_call in turn.tool_calls)
        for turn in turns
    )
