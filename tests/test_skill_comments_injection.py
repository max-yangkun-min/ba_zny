from __future__ import annotations

import sqlite3
from pathlib import Path

from blade_agent.host.memory import MemoryInjectionCoordinator, MemoryStore
from blade_agent.host.memory.lexical import LexicalMemoryService


class FakeSearchService:
    def search_memory(self, *, query, user_id, scope, owner, limit):
        if scope == "user":
            return [{"id": "mem0-user", "score": 0.1, "normalized_score": 0.9}]
        if scope == "biz_role":
            return [{"id": "mem0-role", "score": 0.2, "normalized_score": 0.83}]
        return []


def test_skill_comment_injection_can_exclude_general_memory() -> None:
    store = MemoryStore(Path("test.db"), conn=sqlite3.connect(":memory:"))
    store.add("feedback", "通用偏好", "s1", user_id="u1")
    store.add("feedback", "这个 skill 的评论", "s1", user_id="u1", skill_name="skill/a")

    result = MemoryInjectionCoordinator(store).inject(
        user_id="u1",
        skill_name="skill/a",
        update_hit_count=False,
        include_general=False,
    )

    assert [item["content"] for item in result["injected"]] == ["这个 skill 的评论"]
    assert result["general_memories"] == []


def test_top_level_memory_injection_does_not_include_skill_comments() -> None:
    store = MemoryStore(Path("test.db"), conn=sqlite3.connect(":memory:"))
    store.add("feedback", "通用偏好", "s1", user_id="u1")
    store.add("feedback", "这个 skill 的评论", "s1", user_id="u1", skill_name="skill/a")

    result = MemoryInjectionCoordinator(store).inject(
        user_id="u1",
        skill_name=None,
        update_hit_count=False,
    )

    assert [item["content"] for item in result["injected"]] == ["通用偏好"]


def test_store_maps_skill_name_to_skill_comment_record_type() -> None:
    store = MemoryStore(Path("test.db"), conn=sqlite3.connect(":memory:"))

    comment_id = store.add(
        "feedback",
        "这个 skill 的评论",
        "s1",
        user_id="u1",
        skill_name="skill/a",
    )
    general_id = store.add("feedback", "通用偏好", "s1", user_id="u1")

    comment = store.get(comment_id, user_id="u1")
    general = store.get(general_id, user_id="u1")

    assert comment is not None
    assert comment["record_type"] == "skill_comment"
    assert comment["scope"] == "skill_comment"
    assert comment["owner"] == "skill/a"
    assert general is not None
    assert general["record_type"] == "memory"
    assert general["scope"] == "user"
    assert general["owner"] == "u1"


def test_chat_memory_injection_uses_query_for_user_and_biz_role_memory() -> None:
    store = MemoryStore(Path("test.db"), conn=sqlite3.connect(":memory:"))
    user_id = store.add(
        "feedback",
        "用户希望 PRD 先写业务背景。",
        "s1",
        user_id="u1",
        record_type="memory",
        scope="user",
        owner="u1",
        topic="prd",
        mem0_id="mem0-user",
    )
    role_id = store.add(
        "experience",
        "产品开发前端角色需要先给出组件拆分。",
        "s2",
        user_id="u1",
        record_type="memory",
        scope="biz_role",
        owner="solution:product/biz_role:frontend",
        topic="frontend_plan",
        mem0_id="mem0-role",
    )
    store.add(
        "feedback",
        "这个 skill 的评论不进入对话语义召回。",
        "s3",
        user_id="u1",
        skill_name="skill/a",
    )

    result = MemoryInjectionCoordinator(store, FakeSearchService()).inject_for_chat(
        user_id="u1",
        query="帮我写一个前端 PRD",
        biz_role_owner="solution:product/biz_role:frontend",
        update_hit_count=False,
    )

    assert [item["id"] for item in result["injected"]] == [user_id, role_id]


def test_chat_memory_injection_supports_anonymous_user_memory() -> None:
    store = MemoryStore(Path("test.db"), conn=sqlite3.connect(":memory:"))
    memory_id = store.add(
        "feedback",
        "本地用户希望 PRD 先写业务背景。",
        "s1",
        user_id=None,
        record_type="memory",
        scope="user",
        owner="",
        topic="prd",
        mem0_id="mem0-user",
    )

    result = MemoryInjectionCoordinator(store, FakeSearchService()).inject_for_chat(
        user_id=None,
        query="帮我写一个 PRD",
        update_hit_count=False,
    )

    assert [item["id"] for item in result["injected"]] == [memory_id]


def test_chat_memory_injection_accepts_lexical_memory_ids() -> None:
    store = MemoryStore(Path("test.db"), conn=sqlite3.connect(":memory:"))
    memory_id = store.add(
        "feedback",
        "用户希望 PRD 先写业务背景。",
        "s1",
        user_id="u1",
        record_type="memory",
        scope="user",
        owner="u1",
        topic="prd",
    )

    result = MemoryInjectionCoordinator(store, LexicalMemoryService(store=store)).inject_for_chat(
        user_id="u1",
        query="帮我写 PRD，开头怎么组织？",
        update_hit_count=False,
    )

    assert [item["id"] for item in result["injected"]] == [memory_id]
