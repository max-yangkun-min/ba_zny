"""Memory engine service boundary.

This module is the only place that knows how to construct and call mem0.
Product code should depend on ``MemoryService`` so scope, permissions,
canonical rows, and score normalization stay under blade-agent control.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol

from .relevance import normalize_vector_score
from .store import _UNSET, MemoryStore

logger = logging.getLogger(__name__)


class MemoryServiceError(RuntimeError):
    """Raised when the required memory engine cannot be initialized or used."""


class Mem0Client(Protocol):
    def add(
        self,
        messages: list[dict[str, str]] | str,
        *,
        user_id: str | None = None,
        metadata: dict[str, Any] | None = None,
        infer: bool = True,
    ) -> Any: ...

    def get(self, memory_id: str) -> Any: ...

    def search(
        self,
        query: str,
        *,
        filters: dict[str, Any] | None = None,
        top_k: int | None = None,
    ) -> Any: ...

    def update(self, memory_id: str, data: str) -> Any: ...

    def delete(self, memory_id: str) -> Any: ...


@dataclass(frozen=True, slots=True)
class MemoryEngineConfig:
    chroma_path: Path
    chroma_collection: str = "blade_agent_memory"
    llm_model: str = ""
    llm_api_key: str = ""
    llm_base_url: str = ""
    embedding_provider: str = "huggingface"
    embedding_model: str = ""
    embedding_base_url: str = ""
    embedding_api_key: str = ""
    embedding_dims: int = 0


def _extract_mem0_id(result: Any) -> str | None:
    if isinstance(result, dict):
        for key in ("id", "memory_id"):
            value = result.get(key)
            if value:
                return str(value)
        results = result.get("results") or result.get("memories")
        if isinstance(results, list) and results:
            return _extract_mem0_id(results[0])
    if isinstance(result, list) and result:
        return _extract_mem0_id(result[0])
    return None


def _iter_mem0_results(raw: Any) -> list[dict[str, Any]]:
    if isinstance(raw, dict):
        for key in ("results", "memories"):
            value = raw.get(key)
            if isinstance(value, list):
                return [item for item in value if isinstance(item, dict)]
        return [raw]
    if isinstance(raw, list):
        return [item for item in raw if isinstance(item, dict)]
    return []


def create_mem0_client(config: MemoryEngineConfig) -> Mem0Client:
    provider = (config.embedding_provider or "huggingface").strip()
    embedding_model = config.embedding_model.strip()
    if not embedding_model:
        raise MemoryServiceError(
            "Embedding model is required for vector memory. Configure memory YAML "
            "with vector.model, or use mode: lexical."
        )
    if provider == "huggingface" and not Path(embedding_model).exists():
        raise MemoryServiceError(
            "Local embedding model path does not exist for memory: "
            f"{embedding_model}. Configure an external embedding provider or use mode: lexical."
        )

    try:
        from mem0 import Memory  # type: ignore
    except Exception as exc:  # pragma: no cover - covered by service init test via monkeypatch
        raise MemoryServiceError(
            "mem0 Python SDK is required when memory is enabled. "
            "Install the mem0ai package and restart the service."
        ) from exc

    vector_config: dict[str, Any] = {
        "collection_name": config.chroma_collection,
        "path": str(config.chroma_path),
    }

    embedder_provider = "openai" if provider == "openai_compatible" else provider
    embedder_config: dict[str, Any] = {"model": embedding_model}
    if config.embedding_dims:
        embedder_config["embedding_dims"] = config.embedding_dims
    elif provider == "huggingface":
        embedder_config["embedding_dims"] = 768
    if config.embedding_api_key:
        embedder_config["api_key"] = config.embedding_api_key
    if config.embedding_base_url:
        embedder_config["openai_base_url"] = config.embedding_base_url

    llm_config: dict[str, Any] = {}
    if config.llm_model:
        llm_config["model"] = config.llm_model
    if config.llm_api_key:
        llm_config["api_key"] = config.llm_api_key
    if config.llm_base_url:
        llm_config["openai_base_url"] = config.llm_base_url

    try:
        return Memory.from_config(
            {
                "vector_store": {
                    "provider": "chroma",
                    "config": vector_config,
                },
                "llm": {
                    "provider": "openai",
                    "config": llm_config,
                },
                "embedder": {
                    "provider": embedder_provider,
                    "config": embedder_config,
                },
            }
        )
    except Exception as exc:
        raise MemoryServiceError(f"Failed to initialize mem0 + Chroma: {exc}") from exc


class MemoryService:
    """Coordinates blade-agent memory rows with mem0 vector records."""

    def __init__(self, *, store: MemoryStore, client: Mem0Client) -> None:
        self._store = store
        self._client = client

    def _add_to_mem0(
        self,
        *,
        content: str,
        source_session: str,
        user_id: str | None,
        scope: str,
        owner: str,
        topic: str | None,
        type: str,
    ) -> str | None:
        metadata = {
            "record_type": "memory",
            "scope": scope,
            "owner": owner,
            "topic": topic,
            "source_session": source_session,
            "type": type,
        }
        try:
            mem0_result = self._client.add(
                [{"role": "assistant", "content": content}],
                user_id=user_id,
                metadata=metadata,
                infer=False,
            )
        except Exception as exc:
            raise MemoryServiceError(f"mem0 add failed: {exc}") from exc
        return _extract_mem0_id(mem0_result)

    def index_memory(
        self,
        *,
        content: str,
        source_session: str,
        user_id: str | None,
        scope: str,
        owner: str,
        topic: str | None,
        type: str,
    ) -> str | None:
        """Index an existing canonical row; never create another SQL memory."""
        index_id = self._add_to_mem0(
            content=content, source_session=source_session, user_id=user_id,
            scope=scope, owner=owner, topic=topic, type=type,
        )
        if not index_id:
            raise MemoryServiceError("memory index did not return an ID")
        return index_id

    def delete_memory_index(self, index_id: str) -> None:
        """Retry cleanup safely after a lost delete response or SQL commit."""
        if self._client.get(index_id) is not None:
            self._client.delete(index_id)

    def add_memory(
        self,
        *,
        type: str,
        content: str,
        source_session: str,
        user_id: str | None,
        scope: str,
        owner: str,
        topic: str | None = None,
        write_reason: str | None = None,
    ) -> int:
        mem0_id = self._add_to_mem0(
            content=content,
            source_session=source_session,
            user_id=user_id,
            scope=scope,
            owner=owner,
            topic=topic,
            type=type,
        )
        return self._store.add(
            type=type,
            content=content,
            source_session=source_session,
            user_id=user_id,
            record_type="memory",
            scope=scope,
            owner=owner,
            topic=topic,
            mem0_id=mem0_id,
            write_reason=write_reason,
        )

    def add_skill_comment(
        self,
        *,
        type: str,
        content: str,
        source_session: str,
        user_id: str | None,
        skill_name: str,
        topic: str | None = None,
        write_reason: str | None = None,
    ) -> int:
        return self._store.add(
            type=type,
            content=content,
            source_session=source_session,
            user_id=user_id,
            skill_name=skill_name,
            record_type="skill_comment",
            scope="skill_comment",
            owner=skill_name,
            topic=topic,
            write_reason=write_reason,
        )

    def replace_memory(
        self,
        *,
        target_memory_id: int,
        type: str,
        content: str,
        source_session: str,
        user_id: str | None,
        scope: str,
        owner: str,
        topic: str | None,
        write_reason: str | None = None,
    ) -> int:
        old_row = self._store.get(target_memory_id, user_id=user_id)
        replace_shared_row = False
        if old_row is None and scope == "biz_role":
            old_row = self._store.get_by_scope_owner(
                target_memory_id,
                scope=scope,
                owner=owner,
            )
            replace_shared_row = old_row is not None
        new_id = self.add_memory(
            type=type,
            content=content,
            source_session=source_session,
            user_id=user_id,
            scope=scope,
            owner=owner,
            topic=topic,
            write_reason=write_reason,
        )
        self._store.supersede(
            target_memory_id,
            superseded_by=new_id,
            user_id=user_id,
            include_all_users=replace_shared_row,
        )
        if old_row and old_row.get("mem0_id"):
            try:
                self._client.delete(str(old_row["mem0_id"]))
            except Exception:
                pass
        return new_id

    def update_memory(
        self,
        *,
        memory_id: int,
        user_id: str | None,
        content: str | None = None,
        type: str | None = None,
        skill_name: Any = _UNSET,
        disabled: int | None = None,
        record_type: str | None = None,
        scope: str | None = None,
        owner: str | None = None,
        topic: str | None = None,
        write_reason: str | None = None,
    ) -> bool:
        row = self._store.get(memory_id, user_id=user_id)
        if row is None:
            return False
        ok = self._store.update(
            memory_id,
            user_id=user_id,
            content=content,
            type=type,
            skill_name=skill_name,
            disabled=disabled,
            record_type=record_type,
            scope=scope,
            owner=owner,
            topic=topic,
            write_reason=write_reason,
        )
        if not ok:
            return False
        updated = self._store.get(memory_id, user_id=user_id)
        if updated is None:
            return False
        old_mem0_id = str(row["mem0_id"]) if row.get("mem0_id") else ""
        old_was_memory = row.get("record_type") == "memory"
        is_memory = updated.get("record_type") == "memory"
        if old_was_memory and not is_memory and old_mem0_id:
            try:
                self._client.delete(old_mem0_id)
            except Exception as exc:
                raise MemoryServiceError(f"mem0 delete failed: {exc}") from exc
            self._store.update(memory_id, user_id=user_id, mem0_id=None)
            return True
        if not is_memory:
            return True
        metadata_changed = any(
            value is not None
            for value in (type, record_type, scope, owner, topic)
        )
        was_disabled = int(row.get("disabled") or 0) == 1
        is_disabled = int(updated.get("disabled") or 0) == 1
        if disabled == 1 and old_mem0_id:
            try:
                self._client.delete(old_mem0_id)
            except Exception as exc:
                raise MemoryServiceError(f"mem0 delete failed: {exc}") from exc
        elif not is_disabled and (disabled == 0 and was_disabled or not old_mem0_id):
            mem0_id = self._add_to_mem0(
                content=str(updated["content"]),
                source_session=str(updated["source_session"]),
                user_id=updated.get("user_id"),
                scope=str(updated["scope"] or ""),
                owner=str(updated["owner"] or ""),
                topic=updated.get("topic"),
                type=str(updated["type"]),
            )
            if mem0_id:
                self._store.update(memory_id, user_id=user_id, mem0_id=mem0_id)
        elif not is_disabled and metadata_changed and old_mem0_id:
            try:
                self._client.delete(old_mem0_id)
            except Exception as exc:
                raise MemoryServiceError(f"mem0 delete failed: {exc}") from exc
            mem0_id = self._add_to_mem0(
                content=str(updated["content"]),
                source_session=str(updated["source_session"]),
                user_id=updated.get("user_id"),
                scope=str(updated["scope"] or ""),
                owner=str(updated["owner"] or ""),
                topic=updated.get("topic"),
                type=str(updated["type"]),
            )
            if mem0_id:
                self._store.update(memory_id, user_id=user_id, mem0_id=mem0_id)
        elif not is_disabled and content is not None and old_mem0_id:
            try:
                self._client.update(old_mem0_id, content)
            except Exception as exc:
                raise MemoryServiceError(f"mem0 update failed: {exc}") from exc
        return True

    def delete_memory(self, *, memory_id: int, user_id: str) -> bool:
        row = self._store.get(memory_id, user_id=user_id)
        if row is None:
            return False
        if row.get("record_type") == "memory" and row.get("mem0_id"):
            try:
                self._client.delete(str(row["mem0_id"]))
            except Exception as exc:
                # 向量库删不掉不该拦住用户删记忆：召回只认本地库里还活着的行，
                # 向量残留检索不到，而报错会让用户点了删除毫无反应。
                logger.warning("mem0 delete failed, dropping local memory anyway: %s", exc)
        return self._store.delete(memory_id, user_id=user_id)

    def search_memory(
        self,
        *,
        query: str,
        user_id: str | None,
        scope: str,
        owner: str,
        limit: int = 8,
    ) -> list[dict[str, Any]]:
        allowed_rows = self._store.list_active_memory_candidates(
            user_id=user_id,
            scope=scope,
            owner=owner,
            limit=max(limit * 4, 20),
        )
        allowed_by_mem0_id = {
            str(row["mem0_id"]): row for row in allowed_rows if row.get("mem0_id")
        }
        if not allowed_by_mem0_id:
            return []

        filters = {"record_type": "memory", "scope": scope, "owner": owner}
        if scope == "user" and user_id is not None:
            filters["user_id"] = user_id
        try:
            raw = self._client.search(query, filters=filters, top_k=max(limit * 4, 20))
        except Exception as exc:
            raise MemoryServiceError(f"mem0 search failed: {exc}") from exc

        results: list[dict[str, Any]] = []
        for item in _iter_mem0_results(raw):
            row = allowed_by_mem0_id.get(str(item.get("id")))
            if row is None:
                continue
            raw_score = item.get("score")
            normalized = normalize_vector_score(raw_score, kind="l2_distance")
            item = dict(item)
            item["normalized_score"] = normalized.similarity
            item["raw_score"] = normalized.raw_score
            item["memory_id"] = row["id"]
            item["content"] = row["content"]
            item["topic"] = row.get("topic")
            results.append(item)
            if len(results) >= limit:
                break
        return results
