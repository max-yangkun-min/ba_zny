from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from typing import Any

import pytest

from blade_agent.host.engine import Engine
from blade_agent.host.llm import EngineConfig
from blade_agent.host.memory import (
    MemoryManagerAgent,
    MemoryManagerContext,
    MemoryService,
    MemoryStore,
)

from tests.test_memory_service import FakeMem0Client


class ToolCallLLM:
    def __init__(self, responses: list[dict[str, Any]]) -> None:
        self.responses = responses
        self.calls: list[dict[str, Any]] = []

    @property
    def default_model(self) -> str:
        return "fake"

    def prepare_history(self, messages, *, config=None):
        return messages

    async def complete(self, messages, *, tools=None, config=None, **kwargs):
        self.calls.append({"messages": messages, "tools": tools})
        return self.responses.pop(0)


def _tool_call(name: str, args: dict[str, Any], id: str = "call_1") -> dict[str, Any]:
    return {
        "role": "assistant",
        "tool_calls": [
            {
                "id": id,
                "type": "function",
                "function": {"name": name, "arguments": json.dumps(args)},
            }
        ],
    }


def _agent(llm: ToolCallLLM, store: MemoryStore) -> MemoryManagerAgent:
    return MemoryManagerAgent(llm=llm, service=_service(store), store=store)


def _service(store: MemoryStore) -> MemoryService:
    return MemoryService(store=store, client=FakeMem0Client())


def _store() -> MemoryStore:
    return MemoryStore(Path("test.db"), conn=sqlite3.connect(":memory:"))


@pytest.mark.asyncio
async def test_memory_manager_agent_can_finish_without_writing() -> None:
    store = _store()
    llm = ToolCallLLM([_tool_call("finish", {"reason": "只是寒暄"})])

    result = await _agent(llm, store).run(
        MemoryManagerContext(session_id="s1", user_id="u1", messages=())
    )

    assert result.finish_reason == "只是寒暄"
    assert store.count() == 0


@pytest.mark.asyncio
async def test_memory_review_projects_images_without_mutating_chat_history() -> None:
    from copy import deepcopy

    from blade_agent.host.memory.store import _serialize_messages

    image_data = "image-bytes-should-not-be-tokenized" * 1000
    history = [
        {"role": "user", "content": [
            {"type": "text", "text": "请记住图中的校验结论"},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64," + image_data}},
        ]},
        {"role": "assistant", "content": "校验通过", "tool_calls": [
            {"id": "read-1", "type": "function", "function": {"name": "Read", "arguments": "{}"}},
        ]},
        {"role": "tool", "tool_call_id": "read-1", "name": "Read", "content": [
            {"type": "text", "text": "四套方案校验通过"},
            {"type": "image", "source": {"type": "base64", "data": image_data}},
        ], "_blocks": [{"image": image_data}], "_display_content": image_data},
        {"role": "user", "content": [
            {"type": "image_url", "image_url": {"url": "https://example.invalid/image.png"}},
        ]},
    ]
    original = deepcopy(history)
    llm = ToolCallLLM([_tool_call("finish", {"reason": "已查看"})])
    await _agent(llm, _store()).run(MemoryManagerContext(
        session_id="s1", user_id="u1", messages=tuple(history),
    ))
    sent = llm.calls[0]["messages"][1]["content"]
    projected = json.loads(sent)["messages"]
    assert len(projected) == len(history)
    assert image_data not in sent
    assert "https://example.invalid" not in sent
    assert "四套方案校验通过" in projected[2]["content"]
    assert projected[1]["tool_calls"] == history[1]["tool_calls"]
    assert projected[2]["tool_call_id"] == "read-1"
    assert projected[3]["content"] == "[image omitted from memory review]"
    assert "_blocks" not in projected[2]
    assert "_display_content" not in projected[2]
    legacy = _serialize_messages(history)
    assert image_data not in legacy
    assert "四套方案校验通过" in legacy
    assert "校验通过" in legacy
    assert history == original


@pytest.mark.asyncio
async def test_memory_manager_agent_writes_user_memory() -> None:
    store = _store()
    llm = ToolCallLLM([
        _tool_call(
            "write_memory",
            {
                "action": "add",
                "record_type": "memory",
                "scope": "user",
                "owner": "u1",
                "type": "feedback",
                "topic": "prd_structure",
                "content": "用户写 PRD 喜欢先背景再验收标准。",
                "reason": "用户明确偏好",
            },
        ),
        _tool_call("finish", {"reason": "写入完成"}, id="call_2"),
    ])

    result = await _agent(llm, store).run(
        MemoryManagerContext(session_id="s1", user_id="u1", messages=())
    )

    assert result.actions[0]["ok"] is True
    items, _ = store.list_page("u1", record_type="memory", scope="user", owner="u1")
    assert len(items) == 1
    assert items[0]["topic"] == "prd_structure"


@pytest.mark.asyncio
async def test_memory_manager_agent_writes_anonymous_user_memory() -> None:
    store = _store()
    llm = ToolCallLLM([
        _tool_call(
            "write_memory",
            {
                "action": "add",
                "record_type": "memory",
                "scope": "user",
                "owner": "",
                "type": "feedback",
                "topic": "prd_structure",
                "content": "本地用户写 PRD 喜欢先背景。",
                "reason": "用户明确偏好",
            },
        ),
        _tool_call("finish", {"reason": "写入完成"}, id="call_2"),
    ])

    result = await _agent(llm, store).run(
        MemoryManagerContext(session_id="s1", user_id=None, messages=())
    )

    assert result.actions[0]["ok"] is True
    items, _ = store.list_page(None, record_type="memory", scope="user", owner="")
    assert len(items) == 1
    assert items[0]["user_id"] is None


@pytest.mark.asyncio
async def test_memory_manager_agent_requires_search_candidate_for_replace() -> None:
    store = _store()
    llm = ToolCallLLM([
        _tool_call(
            "write_memory",
            {
                "action": "replace",
                "record_type": "memory",
                "scope": "user",
                "owner": "u1",
                "type": "feedback",
                "topic": "prd_structure",
                "content": "新偏好",
                "target_memory_id": 999,
                "reason": "用户纠正",
            },
        ),
        _tool_call("finish", {"reason": "结束"}, id="call_2"),
    ])

    result = await _agent(llm, store).run(
        MemoryManagerContext(session_id="s1", user_id="u1", messages=())
    )

    assert result.actions[0]["ok"] is False
    assert store.count() == 0


@pytest.mark.asyncio
async def test_memory_manager_agent_search_then_replace_disables_old() -> None:
    store = _store()
    old_id = store.add(
        "feedback",
        "旧偏好",
        "s0",
        user_id="u1",
        record_type="memory",
        scope="user",
        owner="u1",
        topic="prd_structure",
    )
    llm = ToolCallLLM([
        _tool_call(
            "search_memory",
            {
                "record_type": "memory",
                "scope": "user",
                "owner": "u1",
                "query": "旧偏好",
                "topic": "prd_structure",
            },
        ),
        _tool_call(
            "write_memory",
            {
                "action": "replace",
                "record_type": "memory",
                "scope": "user",
                "owner": "u1",
                "type": "feedback",
                "topic": "prd_structure",
                "content": "新偏好",
                "target_memory_id": old_id,
                "reason": "用户纠正",
            },
            id="call_2",
        ),
        _tool_call("finish", {"reason": "完成"}, id="call_3"),
    ])

    await _agent(llm, store).run(
        MemoryManagerContext(session_id="s1", user_id="u1", messages=())
    )

    old = store.get(old_id, user_id="u1")
    assert old is not None
    assert old["disabled"] == 1
    assert old["superseded_by"] is not None


@pytest.mark.asyncio
async def test_memory_manager_agent_writes_skill_comment_only_for_current_skill() -> None:
    store = _store()
    llm = ToolCallLLM([
        _tool_call(
            "write_memory",
            {
                "action": "add",
                "record_type": "skill_comment",
                "scope": "skill_comment",
                "owner": "skill/a",
                "type": "feedback",
                "topic": "output_order",
                "content": "这个 skill 输出先列结论。",
                "reason": "用户纠正 skill 输出顺序",
            },
        ),
        _tool_call("finish", {"reason": "完成"}, id="call_2"),
    ])

    await _agent(llm, store).run(
        MemoryManagerContext(
            session_id="s1",
            user_id="u1",
            skill_names=("skill/a",),
            messages=(),
        )
    )

    items, _ = store.list_page("u1", record_type="skill_comment", owner="skill/a")
    assert len(items) == 1


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
async def test_engine_finalize_uses_memory_manager_agent_when_service_is_available(
    tmp_path,
) -> None:
    store = _store()
    llm = ToolCallLLM([
        _tool_call(
            "write_memory",
            {
                "action": "add",
                "record_type": "memory",
                "scope": "user",
                "owner": "u1",
                "type": "feedback",
                "topic": "prd_structure",
                "content": "用户写 PRD 喜欢先背景再验收标准。",
                "reason": "用户明确偏好",
            },
        ),
        _tool_call("finish", {"reason": "完成"}, id="call_2"),
    ])
    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(),
        llm_client=llm,
        memory_store=store,
        memory_service=_service(store),
    )

    await engine.finalize_pending_memory_extraction(
        "s1",
        {
            "messages": [{"role": "user", "content": "以后 PRD 先写背景。"}],
            "user_id": "u1",
            "skill_name": None,
            "solution_id": None,
            "biz_role_id": None,
        },
    )

    items, _ = store.list_page("u1", record_type="memory", scope="user", owner="u1")
    assert len(items) == 1
    assert items[0]["topic"] == "prd_structure"
