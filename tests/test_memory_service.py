from __future__ import annotations

import sqlite3
from pathlib import Path
from typing import Any

import pytest

from blade_agent.host.memory import (
    LexicalMemoryService,
    MemoryService,
    MemoryServiceError,
    MemoryStore,
    load_memory_backend_config,
)
from blade_agent.host.memory.service import MemoryEngineConfig, create_mem0_client
from blade_agent.host.memory.lexical import tokenize_memory_text


class FakeMem0Client:
    def __init__(self) -> None:
        self.add_calls: list[dict[str, Any]] = []
        self.search_calls: list[dict[str, Any]] = []
        self.update_calls: list[dict[str, Any]] = []
        self.delete_calls: list[str] = []

    def add(self, messages, *, user_id=None, metadata=None, infer=True):
        self.add_calls.append(
            {"messages": messages, "user_id": user_id, "metadata": metadata, "infer": infer}
        )
        return {"id": f"mem0-{len(self.add_calls)}"}

    def search(self, query, *, user_id=None, filters=None, limit=None, top_k=None):
        self.search_calls.append(
            {"query": query, "user_id": user_id, "filters": filters, "limit": limit, "top_k": top_k}
        )
        return [{"id": "mem0-1", "memory": "PRD 偏好", "score": 3.0}]

    def update(self, memory_id, data):
        self.update_calls.append({"memory_id": memory_id, "data": data})
        return {"id": memory_id, "memory": data}

    def delete(self, memory_id):
        self.delete_calls.append(memory_id)
        return {"id": memory_id}


def _store() -> MemoryStore:
    return MemoryStore(Path("test.db"), conn=sqlite3.connect(":memory:"))


def test_memory_store_migrates_anonymous_user_memory_owner_to_empty_string(
    tmp_path: Path,
) -> None:
    # 走真实文件路径（非 conn= 注入）：legacy 补列/回填只在 db_path-only 分支跑
    # （conn= 分支是"建全新 schema"的测试专用旁路，见 MemoryStore.__init__）。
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


def test_memory_service_add_memory_writes_mem0_and_store() -> None:
    store = _store()
    client = FakeMem0Client()
    service = MemoryService(store=store, client=client)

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
    assert row["mem0_id"] == "mem0-1"
    assert row["record_type"] == "memory"
    assert row["scope"] == "user"
    assert row["owner"] == "u1"
    assert client.add_calls[0]["metadata"]["topic"] == "prd_structure"
    assert client.add_calls[0]["infer"] is False


def test_memory_service_skill_comment_does_not_write_mem0() -> None:
    store = _store()
    client = FakeMem0Client()
    service = MemoryService(store=store, client=client)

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
    assert client.add_calls == []


def test_memory_service_replace_disables_old_row() -> None:
    store = _store()
    client = FakeMem0Client()
    service = MemoryService(store=store, client=client)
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
    assert client.delete_calls == ["mem0-1"]


def test_memory_service_replace_can_supersede_biz_role_memory_from_other_user() -> None:
    store = _store()
    client = FakeMem0Client()
    service = MemoryService(store=store, client=client)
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
    assert client.delete_calls == ["mem0-1"]


def test_memory_service_update_and_delete_sync_mem0() -> None:
    store = _store()
    client = FakeMem0Client()
    service = MemoryService(store=store, client=client)
    memory_id = service.add_memory(
        type="feedback",
        content="旧内容",
        source_session="s1",
        user_id="u1",
        scope="user",
        owner="u1",
    )

    assert service.update_memory(memory_id=memory_id, user_id="u1", content="新内容")
    assert client.update_calls == [{"memory_id": "mem0-1", "data": "新内容"}]

    assert service.delete_memory(memory_id=memory_id, user_id="u1")
    assert client.delete_calls == ["mem0-1"]
    assert store.get(memory_id, user_id="u1") is None


def test_memory_service_delete_survives_mem0_failure() -> None:
    """向量库删不掉也要把记忆删干净，否则用户点了删除毫无反应。"""
    store = _store()
    client = FakeMem0Client()
    service = MemoryService(store=store, client=client)
    memory_id = service.add_memory(
        type="feedback",
        content="旧内容",
        source_session="s1",
        user_id="u1",
        scope="user",
        owner="u1",
    )

    def _boom(memory_id: str) -> None:
        raise RuntimeError("mem0 unreachable")

    client.delete = _boom  # type: ignore[method-assign]

    assert service.delete_memory(memory_id=memory_id, user_id="u1")
    assert store.get(memory_id, user_id="u1") is None


def test_memory_service_reindexes_when_reenabled() -> None:
    store = _store()
    client = FakeMem0Client()
    service = MemoryService(store=store, client=client)
    memory_id = service.add_memory(
        type="feedback",
        content="旧内容",
        source_session="s1",
        user_id="u1",
        scope="user",
        owner="u1",
    )

    assert service.update_memory(memory_id=memory_id, user_id="u1", disabled=1)
    assert client.delete_calls == ["mem0-1"]
    assert service.update_memory(memory_id=memory_id, user_id="u1", disabled=0)

    row = store.get(memory_id, user_id="u1")
    assert row is not None
    assert row["mem0_id"] == "mem0-2"
    assert len(client.add_calls) == 2


def test_memory_service_does_not_update_mem0_while_disabled() -> None:
    store = _store()
    client = FakeMem0Client()
    service = MemoryService(store=store, client=client)
    memory_id = service.add_memory(
        type="feedback",
        content="旧内容",
        source_session="s1",
        user_id="u1",
        scope="user",
        owner="u1",
    )

    assert service.update_memory(memory_id=memory_id, user_id="u1", disabled=1)
    assert service.update_memory(memory_id=memory_id, user_id="u1", content="禁用后编辑")

    row = store.get(memory_id, user_id="u1")
    assert row is not None
    assert row["content"] == "禁用后编辑"
    assert client.delete_calls == ["mem0-1"]
    assert client.update_calls == []


def test_memory_service_reindexes_when_metadata_changes() -> None:
    store = _store()
    client = FakeMem0Client()
    service = MemoryService(store=store, client=client)
    memory_id = service.add_memory(
        type="feedback",
        content="共享流程",
        source_session="s1",
        user_id="u1",
        scope="user",
        owner="u1",
    )

    assert service.update_memory(
        memory_id=memory_id,
        user_id="u1",
        scope="biz_role",
        owner="solution:dev/biz_role:frontend",
        topic="review_flow",
    )

    row = store.get(memory_id, user_id="u1")
    assert row is not None
    assert row["mem0_id"] == "mem0-2"
    assert client.delete_calls == ["mem0-1"]
    assert client.add_calls[1]["metadata"]["scope"] == "biz_role"
    assert client.add_calls[1]["metadata"]["owner"] == "solution:dev/biz_role:frontend"


def test_memory_service_indexes_when_skill_comment_becomes_memory() -> None:
    store = _store()
    client = FakeMem0Client()
    service = MemoryService(store=store, client=client)
    memory_id = service.add_skill_comment(
        type="feedback",
        content="PRD 开头要写业务背景",
        source_session="s1",
        user_id="u1",
        skill_name="prd",
    )

    assert service.update_memory(
        memory_id=memory_id,
        user_id="u1",
        skill_name=None,
        record_type="memory",
        scope="user",
        owner="u1",
    )

    row = store.get(memory_id, user_id="u1")
    assert row is not None
    assert row["record_type"] == "memory"
    assert row["mem0_id"] == "mem0-1"
    assert client.add_calls[0]["metadata"]["scope"] == "user"
    assert client.add_calls[0]["metadata"]["owner"] == "u1"


def test_memory_service_clears_mem0_id_when_memory_becomes_skill_comment() -> None:
    store = _store()
    client = FakeMem0Client()
    service = MemoryService(store=store, client=client)
    memory_id = service.add_memory(
        type="feedback",
        content="PRD 开头要写业务背景",
        source_session="s1",
        user_id="u1",
        scope="user",
        owner="u1",
    )

    assert service.update_memory(
        memory_id=memory_id,
        user_id="u1",
        skill_name="prd",
        record_type="skill_comment",
        scope="skill_comment",
        owner="prd",
    )

    row = store.get(memory_id, user_id="u1")
    assert row is not None
    assert row["record_type"] == "skill_comment"
    assert row["mem0_id"] is None
    assert client.delete_calls == ["mem0-1"]


def test_memory_service_search_normalizes_chroma_distance() -> None:
    store = _store()
    store.add(
        type="feedback",
        content="PRD 偏好",
        source_session="s1",
        user_id="u1",
        record_type="memory",
        scope="user",
        owner="u1",
        mem0_id="mem0-1",
    )
    service = MemoryService(store=store, client=FakeMem0Client())

    results = service.search_memory(
        query="PRD",
        user_id="u1",
        scope="user",
        owner="u1",
    )

    assert results[0]["normalized_score"] == 0.25
    assert service._client.search_calls[0]["user_id"] is None
    assert service._client.search_calls[0]["filters"]["user_id"] == "u1"
    assert service._client.search_calls[0]["top_k"] == 32


def test_memory_service_search_preserves_null_user_rows() -> None:
    store = _store()
    store.add(
        type="feedback",
        content="本地偏好",
        source_session="s1",
        user_id=None,
        record_type="memory",
        scope="user",
        owner="",
        mem0_id="mem0-1",
    )
    service = MemoryService(store=store, client=FakeMem0Client())

    results = service.search_memory(query="本地", user_id=None, scope="user", owner="")

    assert len(results) == 1
    assert service._client.search_calls[0]["filters"] == {
        "record_type": "memory",
        "scope": "user",
        "owner": "",
    }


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
        mem0_id="mem0-1",
    )
    service = MemoryService(store=store, client=FakeMem0Client())

    # 作者本人：默认就能搜到自己写的共享记忆。
    author_results = service.search_memory(
        query="规范", user_id="author", scope="biz_role", owner=owner
    )
    assert len(author_results) == 1

    # 其他用户没手动启用过：默认搜不到（opt-in）。
    results = service.search_memory(query="规范", user_id="reader", scope="biz_role", owner=owner)
    assert len(results) == 0

    # 手动启用后才搜得到，且检索请求本身不按 user_id 过滤。
    store.set_user_override(memory_id, "reader", False)
    results_after_optin = service.search_memory(
        query="规范", user_id="reader", scope="biz_role", owner=owner
    )
    assert len(results_after_optin) == 1
    assert "user_id" not in service._client.search_calls[-1]["filters"]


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


def test_memory_config_yaml_versioned_auto_vector(tmp_path) -> None:
    path = tmp_path / "memory.yaml"
    path.write_text(
        """
version: 1
mode: auto
vector:
  provider: openai_compatible
  model: text-embedding-v4
  base_url: https://example.test/v1
  api_key_env: TEST_EMBEDDING_KEY
  dims: 1024
lexical:
  tokenizer: simple
  min_score: 0.2
""",
        encoding="utf-8",
    )

    config = load_memory_backend_config(path, workspace=tmp_path)

    assert config.version == 1
    assert config.mode == "auto"
    assert config.vector.provider == "openai_compatible"
    assert config.vector.model == "text-embedding-v4"
    assert config.vector.dims == 1024
    assert config.lexical.min_score == 0.2


def test_memory_config_defaults_to_lexical_ready_when_yaml_missing(tmp_path) -> None:
    config = load_memory_backend_config(None, workspace=tmp_path)

    assert config.version == 1
    assert config.mode == "auto"
    assert not config.vector_configured


def test_create_mem0_client_builds_huggingface_config(monkeypatch, tmp_path) -> None:
    captured: dict[str, Any] = {}
    embedding_dir = tmp_path / "embedding-gemma-300m"
    embedding_dir.mkdir()

    class FakeMemory:
        @classmethod
        def from_config(cls, config):
            captured["config"] = config
            return FakeMem0Client()

    monkeypatch.setitem(__import__("sys").modules, "mem0", type("M", (), {"Memory": FakeMemory}))

    client = create_mem0_client(
        MemoryEngineConfig(
            chroma_path=tmp_path / "chroma",
            llm_model="deepseek/deepseek-v4-flash",
            llm_api_key="sk-test",
            llm_base_url="https://openrouter.ai/api/v1",
            embedding_model=str(embedding_dir),
        )
    )

    assert isinstance(client, FakeMem0Client)
    assert captured["config"]["vector_store"]["provider"] == "chroma"
    assert captured["config"]["llm"]["config"]["model"] == "deepseek/deepseek-v4-flash"
    assert captured["config"]["embedder"]["provider"] == "huggingface"
    assert captured["config"]["embedder"]["config"]["model"] == str(embedding_dir)


def test_create_mem0_client_builds_openai_compatible_embedding_config(monkeypatch, tmp_path) -> None:
    captured: dict[str, Any] = {}

    class FakeMemory:
        @classmethod
        def from_config(cls, config):
            captured["config"] = config
            return FakeMem0Client()

    monkeypatch.setitem(__import__("sys").modules, "mem0", type("M", (), {"Memory": FakeMemory}))

    client = create_mem0_client(
        MemoryEngineConfig(
            chroma_path=tmp_path / "chroma",
            embedding_provider="openai_compatible",
            embedding_model="text-embedding-v4",
            embedding_base_url="https://example.test/v1",
            embedding_api_key="sk-embedding",
            embedding_dims=1024,
        )
    )

    assert isinstance(client, FakeMem0Client)
    assert captured["config"]["embedder"]["provider"] == "openai"
    assert captured["config"]["embedder"]["config"]["model"] == "text-embedding-v4"
    assert captured["config"]["embedder"]["config"]["openai_base_url"] == "https://example.test/v1"
    assert captured["config"]["embedder"]["config"]["api_key"] == "sk-embedding"
    assert captured["config"]["embedder"]["config"]["embedding_dims"] == 1024


def test_create_mem0_client_requires_local_huggingface_model(tmp_path) -> None:
    with pytest.raises(MemoryServiceError, match="Embedding model is required"):
        create_mem0_client(
            MemoryEngineConfig(
                chroma_path=tmp_path / "chroma",
            )
        )
