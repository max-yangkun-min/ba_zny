from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest

from blade_agent.host.memory import (
    LexicalMemoryService,
    MemoryStore,
    load_memory_backend_config,
)
from blade_agent.host.memory.lexical import tokenize_memory_text


def _store() -> MemoryStore:
    return MemoryStore(Path("test.db"), conn=sqlite3.connect(":memory:"))


def test_memory_store_migrates_anonymous_user_memory_owner_to_empty_string(
    tmp_path: Path,
) -> None:
    db_path = tmp_path / ".sessions.db"
    conn = sqlite3.connect(str(db_path))
    conn.execute(
        """
        CREATE TABLE memories (
            id             INTEGER PRIMARY KEY AUTOINCREMENT,
            type           TEXT NOT NULL,
            content        TEXT NOT NULL,
            source_session TEXT NOT NULL,
            user_id        TEXT,
            skill_name     TEXT,
            created_at     TEXT NOT NULL,
            hit_count      INTEGER DEFAULT 0
        )
        """
    )
    conn.execute(
        "INSERT INTO memories (type, content, source_session, user_id, skill_name, created_at)"
        " VALUES (?, ?, ?, ?, ?, ?)",
        ("feedback", "匿名用户喜欢 PRD 先写背景。", "s1", None, None, "2026-05-21T00:00:00Z"),
    )
    conn.commit()
    conn.close()

    store = MemoryStore(db_path)
    row = store.get(1, user_id=None)

    assert row is not None
    assert row["record_type"] == "memory"
    assert row["scope"] == "user"
    assert row["owner"] == ""


def test_memory_service_add_memory_writes_canonical_row() -> None:
    store = _store()
    service = LexicalMemoryService(store=store)

    memory_id = service.add_memory(
        type="feedback",
        content="用户喜欢 PRD 先写背景。",
        source_session="s1",
        user_id="u1",
        scope="user",
        owner="u1",
        topic="prd_structure",
        write_reason="用户明确偏好",
    )

    row = store.get(memory_id, user_id="u1")
    assert row is not None
    assert row["mem0_id"] is None
    assert row["record_type"] == "memory"
    assert row["scope"] == "user"
    assert row["owner"] == "u1"


def test_memory_service_writes_skill_comment() -> None:
    store = _store()
    service = LexicalMemoryService(store=store)

    comment_id = service.add_skill_comment(
        type="feedback",
        content="这个 skill 输出要先列结论。",
        source_session="s1",
        user_id="u1",
        skill_name="skill/a",
        topic="output_order",
    )

    row = store.get(comment_id, user_id="u1")
    assert row is not None
    assert row["record_type"] == "skill_comment"
    assert row["mem0_id"] is None


def test_memory_service_replace_disables_old_row() -> None:
    store = _store()
    service = LexicalMemoryService(store=store)
    old_id = service.add_memory(
        type="feedback",
        content="旧偏好",
        source_session="s1",
        user_id="u1",
        scope="user",
        owner="u1",
        topic="prd_structure",
    )

    new_id = service.replace_memory(
        target_memory_id=old_id,
        type="feedback",
        content="新偏好",
        source_session="s2",
        user_id="u1",
        scope="user",
        owner="u1",
        topic="prd_structure",
        write_reason="用户纠正",
    )

    old_row = store.get(old_id, user_id="u1")
    assert old_row is not None
    assert old_row["disabled"] == 1
    assert old_row["superseded_by"] == new_id


def test_memory_service_replace_can_supersede_biz_role_memory_from_other_user() -> None:
    store = _store()
    service = LexicalMemoryService(store=store)
    owner = "solution:dev/biz_role:frontend"
    old_id = service.add_memory(
        type="feedback",
        content="旧共享规则",
        source_session="s1",
        user_id="author",
        scope="biz_role",
        owner=owner,
        topic="review_flow",
    )

    new_id = service.replace_memory(
        target_memory_id=old_id,
        type="feedback",
        content="新共享规则",
        source_session="s2",
        user_id="reader",
        scope="biz_role",
        owner=owner,
        topic="review_flow",
        write_reason="用户纠正共享规则",
    )

    old_row = store.get(old_id, user_id="author")
    assert old_row is not None
    assert old_row["disabled"] == 1
    assert old_row["superseded_by"] == new_id


def test_memory_service_search_preserves_null_user_rows() -> None:
    store = _store()
    store.add(
        type="feedback",
        content="本地用户希望 PRD 先写业务背景。",
        topic="prd",
        source_session="s1",
        user_id=None,
        record_type="memory",
        scope="user",
        owner="",
    )
    service = LexicalMemoryService(store=store)

    results = service.search_memory(query="PRD 业务背景", user_id=None, scope="user", owner="")

    assert len(results) == 1


def test_memory_service_search_biz_role_across_users() -> None:
    """共享记忆对作者本人默认开，对其他用户默认关（opt-in）——其他用户没手动
    启用过时搜不到，启用后才搜得到，且检索请求本身不按 user_id 过滤（共享桶
    对所有相关用户都是同一份数据，只是"是否生效"按用户各自算）。"""
    store = _store()
    owner = "solution:dev/biz_role:frontend"
    memory_id = store.add(
        type="feedback",
        content="角色共享规范",
        source_session="s1",
        user_id="author",
        record_type="memory",
        scope="biz_role",
        owner=owner,
    )
    service = LexicalMemoryService(store=store)

    author_results = service.search_memory(
        query="角色共享规范", user_id="author", scope="biz_role", owner=owner
    )
    assert len(author_results) == 1

    results = service.search_memory(query="角色共享规范", user_id="reader", scope="biz_role", owner=owner)
    assert len(results) == 0

    store.set_user_override(memory_id, "reader", False)
    results_after_optin = service.search_memory(
        query="角色共享规范", user_id="reader", scope="biz_role", owner=owner
    )
    assert len(results_after_optin) == 1


def test_empty_lexical_memory_skips_tokenizer_and_sees_new_memory(monkeypatch) -> None:
    from blade_agent.host.memory import lexical

    service = LexicalMemoryService(store=_store())
    calls = []
    original = lexical.tokenize_memory_text

    def tokenize(text):
        calls.append(text)
        return original(text)

    monkeypatch.setattr(lexical, "tokenize_memory_text", tokenize)
    args = dict(query="PRD 业务背景", user_id="u1", scope="user", owner="u1")
    assert service.search_memory(**args) == []
    assert calls == []
    service.add_memory(
        type="feedback", content="PRD 必须先写业务背景", source_session="s1",
        user_id="u1", scope="user", owner="u1", topic="prd",
    )
    assert service.search_memory(**args)
    assert calls


def test_lexical_memory_service_writes_and_recalls_without_embedding() -> None:
    store = _store()
    service = LexicalMemoryService(store=store)
    service.add_memory(
        type="feedback",
        content="PRD 必须先写业务背景，然后写验收标准。",
        source_session="s1",
        user_id="u1",
        scope="user",
        owner="u1",
        topic="prd",
    )
    service.add_memory(
        type="feedback",
        content="周报默认按风险、进展、下周计划组织。",
        source_session="s1",
        user_id="u1",
        scope="user",
        owner="u1",
        topic="weekly",
    )

    results = service.search_memory(query="PRD 业务背景怎么写", user_id="u1", scope="user", owner="u1")

    assert results
    assert results[0]["content"] == "PRD 必须先写业务背景，然后写验收标准。"
    assert results[0]["normalized_score"] > 0

    negative_results = service.search_memory(
        query="早餐应该吃什么",
        user_id="u1",
        scope="user",
        owner="u1",
    )

    assert negative_results == []


def test_lexical_memory_service_indexes_conditional_negative_by_trigger() -> None:
    store = _store()
    service = LexicalMemoryService(store=store)
    service.add_memory(
        type="feedback",
        content="写 PRD 时优先按「业务背景 → 需求列表 → 验收标准」的顺序组织。",
        source_session="s1",
        user_id="u1",
        scope="user",
        owner="u1",
        topic="prd",
    )
    service.add_memory(
        type="feedback",
        content="当问早餐或天气时，不要强行联想到 PRD 写作偏好，直接回答即可。",
        source_session="s2",
        user_id="u1",
        scope="user",
        owner="u1",
        topic="avoid_unrelated",
    )

    prd_results = service.search_memory(
        query="我现在要写 PRD，结构怎么安排？",
        user_id="u1",
        scope="user",
        owner="u1",
    )
    unrelated_results = service.search_memory(
        query="早餐吃什么比较好？",
        user_id="u1",
        scope="user",
        owner="u1",
    )

    assert [result["content"] for result in prd_results] == [
        "写 PRD 时优先按「业务背景 → 需求列表 → 验收标准」的顺序组织。"
    ]
    assert unrelated_results == []


def test_lexical_memory_service_ignores_common_instruction_words() -> None:
    store = _store()
    service = LexicalMemoryService(store=store)
    service.add_memory(
        type="feedback",
        content="针对 dev skill 的反馈，回复 review comment 时先引用原评论，再用中文回答。",
        source_session="s1",
        user_id="u1",
        scope="user",
        owner="u1",
        topic="review_comment",
    )

    results = service.search_memory(
        query="早餐吃什么比较好？请简短回答。",
        user_id="u1",
        scope="user",
        owner="u1",
    )

    assert results == []


def test_lexical_memory_service_ignores_generic_skill_word() -> None:
    store = _store()
    service = LexicalMemoryService(store=store)
    service.add_memory(
        type="feedback",
        content="针对 dev skill 的反馈，回复 review comment 时先引用原评论，再用中文回答。",
        source_session="s1",
        user_id="u1",
        scope="user",
        owner="u1",
        topic="dev skill review comment 回复规则",
    )

    generic_results = service.search_memory(
        query="我在使用 skill 时发现一条改进建议，应该怎么记录？",
        user_id="u1",
        scope="user",
        owner="u1",
    )
    specific_results = service.search_memory(
        query="我现在要回复 review comment，应该怎么组织回答？",
        user_id="u1",
        scope="user",
        owner="u1",
    )

    assert generic_results == []
    assert [result["content"] for result in specific_results] == [
        "针对 dev skill 的反馈，回复 review comment 时先引用原评论，再用中文回答。"
    ]


def test_lexical_memory_service_rejects_single_non_topic_overlap() -> None:
    store = _store()
    service = LexicalMemoryService(store=store)
    service.add_memory(
        type="feedback",
        content="审合同时偏好顺序：先列高风险条款，再列建议修改文案。",
        source_session="s1",
        user_id="u1",
        scope="user",
        owner="u1",
        topic="合同审查偏好",
    )
    service.add_memory(
        type="feedback",
        content="写周报时偏好顺序：风险 → 进展 → 下周计划。",
        source_session="s2",
        user_id="u1",
        scope="user",
        owner="u1",
        topic="周报格式偏好",
    )

    results = service.search_memory(
        query="合同风险审查怎么展开？",
        user_id="u1",
        scope="user",
        owner="u1",
    )

    assert [result["content"] for result in results] == [
        "审合同时偏好顺序：先列高风险条款，再列建议修改文案。"
    ]


def test_lexical_memory_tokenizer_uses_jieba_words() -> None:
    tokens = tokenize_memory_text("PRD 必须先写业务背景")

    assert "prd" in tokens
    assert "业务" in tokens
    assert "背景" in tokens


@pytest.mark.parametrize(
    ("mode", "vector"),
    [
        ("auto", "{provider: openai_compatible, model: text-embedding-v4, dims: 1024}"),
        ("vector", "{dims: invalid, api_key_env: MISSING_EMBEDDING_KEY}"),
        ("vector", "invalid"),
        ("lexical", "null"),
    ],
    ids=["auto", "vector-fields", "vector-section", "lexical"],
)
def test_memory_config_uses_lexical_settings(tmp_path, mode, vector) -> None:
    path = tmp_path / "memory.yaml"
    path.write_text(
        f"version: 1\nmode: {mode}\nvector: {vector}\nlexical: {{min_score: 0.2}}\n",
        encoding="utf-8",
    )
    config = load_memory_backend_config(path, workspace=tmp_path)
    assert config.lexical.min_score == 0.2


@pytest.mark.parametrize("body", ["lexical: [", "lexical: []", "lexical: {min_score: invalid}"])
def test_memory_config_still_validates_lexical_settings(tmp_path, body) -> None:
    path = tmp_path / "memory.yaml"
    path.write_text(f"version: 1\n{body}\n", encoding="utf-8")
    with pytest.raises(ValueError):
        load_memory_backend_config(path, workspace=tmp_path)


def test_memory_config_defaults_when_yaml_missing(tmp_path) -> None:
    config = load_memory_backend_config(None, workspace=tmp_path)
    assert config.lexical.min_score == 0.05
