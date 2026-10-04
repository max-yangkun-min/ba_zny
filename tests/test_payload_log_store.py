from __future__ import annotations

import asyncio
import sqlite3
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import pytest
from sqlalchemy.exc import IntegrityError

from blade_agent.host import db
from blade_agent.host.sessions import PayloadLogStore, PayloadRecord, PayloadResponseSummary
from blade_agent.host.sessions.index import SessionIndex
from blade_agent.core.runtime.types import LLMRequestConfig
from blade_agent.core.tracing import build_trace_headers
from blade_agent.host.llm.payload_log import (
    PayloadLoggingLLMClient,
    capture_final_request,
    capture_provider_response,
)
from blade_agent.host.llm import LLMProfile, OpenAICompatLLMClient


def _record(session_id: str, text: str, *, loop_name: str = "root") -> PayloadRecord:
    return PayloadRecord(
        id=f"id-{session_id}-{text}",
        session_id=session_id,
        chat_run_id="run-1",
        model="model-a",
        request_body={"messages": [{"role": "user", "content": text}], "tools": []},
        started_at="2026-05-27T00:00:00+00:00",
        loop_name=loop_name,
    )


class _CapturingLLM:
    default_model = "model-a"

    def prepare_history(
        self,
        messages: list[dict[str, Any]],
        *,
        config: LLMRequestConfig | None = None,
    ) -> list[dict[str, Any]]:
        del config
        return messages

    async def complete(self, messages: list[dict[str, Any]], **_: Any) -> dict[str, Any]:
        capture_final_request(
            {
                "model": "provider-model",
                "messages": messages,
                "stream": True,
                "stream_options": {"include_usage": True},
                "thinking": {"type": "enabled"},
            },
            "https://example.test/v1/chat/completions",
        )
        return {
            "role": "assistant",
            "content": "ok",
            "_finish_reason": "stop",
            "_stream_duration_ms": 1234,
            "_usage": {
                "prompt_tokens": 10,
                "completion_tokens": 2,
                "prompt_tokens_details": {"cached_tokens": 6},
            },
        }


class _CancelledLLM(_CapturingLLM):
    async def complete(self, messages: list[dict[str, Any]], **_: Any) -> dict[str, Any]:
        del messages
        raise asyncio.CancelledError


class _RetryingLLM(_CapturingLLM):
    async def complete(self, messages: list[dict[str, Any]], **_: Any) -> dict[str, Any]:
        for attempt, usage in (
            (1, {"prompt_tokens": 3, "completion_tokens": 0}),
            (2, {"prompt_tokens": 5, "completion_tokens": 2}),
        ):
            capture_final_request(
                {
                    "model": "provider-model",
                    "messages": messages,
                    "attempt": attempt,
                },
                "https://example.test/v1/chat/completions",
            )
            capture_provider_response(
                {
                    "content": "" if attempt == 1 else "ok",
                    "_finish_reason": "stop",
                    "_usage": usage,
                }
            )
        return {"role": "assistant", "content": "ok", "_finish_reason": "stop"}


class _TransportRetryingLLM(_CapturingLLM):
    async def complete(self, messages: list[dict[str, Any]], **_: Any) -> dict[str, Any]:
        capture_final_request(
            {"model": "provider-model", "messages": messages, "attempt": 1},
            "https://example.test/v1/chat/completions",
        )
        capture_final_request(
            {"model": "provider-model", "messages": messages, "attempt": 2},
            "https://example.test/v1/chat/completions",
        )
        response = {
            "content": "ok",
            "_finish_reason": "stop",
            "_usage": {"prompt_tokens": 5, "completion_tokens": 2},
        }
        capture_provider_response(response)
        return response


class _CountingCapturingLLM(_CapturingLLM):
    def __init__(self) -> None:
        self.prepare_calls = 0

    def prepare_history(
        self,
        messages: list[dict[str, Any]],
        *,
        config: LLMRequestConfig | None = None,
    ) -> list[dict[str, Any]]:
        self.prepare_calls += 1
        return super().prepare_history(messages, config=config)


class _ConfigCapturingLLM(_CapturingLLM):
    def __init__(self) -> None:
        self.config: LLMRequestConfig | None = None

    async def complete(
        self,
        messages: list[dict[str, Any]],
        *,
        config: LLMRequestConfig | None = None,
        **kwargs: Any,
    ) -> dict[str, Any]:
        self.config = config
        return await super().complete(messages, config=config, **kwargs)


class _NoNetworkOpenAICompatLLMClient(OpenAICompatLLMClient):
    async def _do_stream(
        self,
        profile: Any,
        compat: Any,
        kwargs: dict[str, Any],
        request_options: dict[str, Any],
        prepared_messages: list[dict[str, Any]],
        **_callbacks: Any,
    ) -> dict[str, Any]:
        del profile, compat, request_options
        capture_final_request(
            {
                "model": kwargs["model"],
                "messages": prepared_messages,
                "tools": kwargs.get("tools", []),
            },
            "https://example.test/v1/chat/completions",
        )
        return {"role": "assistant", "content": "ok", "_finish_reason": "stop"}


@pytest.mark.asyncio
async def test_payload_store_keeps_latest_request_per_agent(tmp_path: Path) -> None:
    store = PayloadLogStore.for_workspace(tmp_path)
    try:
        summary = PayloadResponseSummary(
            finish_reason="stop",
            usage={"prompt_tokens": 2, "completion_tokens": 1},
        )
        for record in (
            _record("s1", "a"),
            _record("s2", "x"),
            _record("s1", "b"),
            _record("s2", "y"),
        ):
            await store.enqueue_completed(record, summary, 12)
        await store.aclose()

        assert [
            item["request_body"]["messages"][0]["content"]
            for item in (
                store.get_payload("s1", row["id"])
                for row in store.list_payloads("s1")
            )
            if item is not None
        ] == ["b"]
        assert [row["seq"] for row in store.list_payloads("s1")] == [1]
        assert [row["seq"] for row in store.list_payloads("s2")] == [1]
        stats = store.query_cache_stats(
            "2026-01-01T00:00:00+00:00",
            "2027-01-01T00:00:00+00:00",
        )
        assert stats["summary"]["total_requests"] == 4
    finally:
        await store.aclose()


@pytest.mark.asyncio
async def test_payload_logging_client_records_final_provider_body(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    write_time = "2099-01-01T00:00:00+00:00"
    monkeypatch.setattr(
        "blade_agent.host.sessions.payload_log_store._now_iso",
        lambda: write_time,
    )
    store = PayloadLogStore.for_workspace(tmp_path)
    client = PayloadLoggingLLMClient(_CapturingLLM(), store)
    config = LLMRequestConfig(
        extra_headers=build_trace_headers("s1", "run-1", "agent:12345678")
    )
    try:
        await client.complete([{"role": "user", "content": "hello"}], config=config)
        await store.aclose()
        [summary] = store.list_payloads("s1")
        assert summary["loop_name"] == "agent:12345678"
        with sqlite3.connect(tmp_path / ".sessions.db") as conn:
            assert conn.execute(
                "SELECT stream_duration_ms FROM llm_call_metrics WHERE session_id='s1'"
            ).fetchone() == (1234,)
        detail = store.get_payload("s1", summary["id"])
        assert detail is not None
        assert detail["finished_at"] != write_time
        assert detail["request_url"] == "https://example.test/v1/chat/completions"
        assert detail["request_body"]["stream_options"] == {"include_usage": True}
        assert detail["request_body"]["thinking"] == {"type": "enabled"}
        stats = store.query_cache_stats(
            "2026-01-01T00:00:00+00:00",
            "2027-01-01T00:00:00+00:00",
        )
        assert stats["summary"] == {
            "total_requests": 1,
            "total_prompt_tokens": 10,
            "total_completion_tokens": 2,
            "total_cached_tokens": 6,
            "cache_hit_rate": 60.0,
        }
    finally:
        await store.aclose()


@pytest.mark.asyncio
async def test_payload_log_links_assembly_canonical_entries_and_wire_repair(
    tmp_path: Path,
) -> None:
    store = PayloadLogStore.for_workspace(tmp_path)
    inner = _NoNetworkOpenAICompatLLMClient(
        LLMProfile(model="test-model", supports_vision=False)
    )
    client = PayloadLoggingLLMClient(inner, store)
    assembly_trace = {
        "system_sections": [
            {
                "name": "platform:base",
                "order": 100,
                "status": "included",
                "chars": 6,
            }
        ],
        "contexts": [
            {
                "name": "agent-instructions",
                "order": 100,
                "status": "present",
                "chars": 9,
                "error_code": None,
            }
        ],
    }
    messages = [
        {
            "role": "system",
            "content": "system",
            "_decision_trace": {"assembly": assembly_trace},
        },
        {
            "role": "user",
            "content": "context-1",
            "_entry_id": "ctx-1",
            "_context": True,
        },
        {
            "role": "user",
            "content": "context-2",
            "_entry_id": "ctx-2",
            "_context": True,
        },
        {
            "role": "user",
            "content": "direct",
            "_entry_id": "user-3",
        },
    ]
    config = LLMRequestConfig(
        extra_headers=build_trace_headers("s1", "run-1", "root")
    )
    try:
        await client.complete(messages, config=config)
        await store.aclose()

        [summary] = store.list_payloads("s1")
        detail = store.get_payload("s1", summary["id"])
        assert detail is not None
        assert detail["decision_trace"]["assembly"] == assembly_trace
        assert detail["decision_trace"]["repairs"] == [
            {
                "kind": "user_messages_merged",
                "detail": "合并相邻的 3 条用户消息",
                "source_entry_ids": ["ctx-1", "ctx-2", "user-3"],
                "output_index": 1,
            }
        ]
        assert [
            message["role"] for message in detail["request_body"]["messages"]
        ] == ["system", "user"]
        forbidden = {
            "_entry_id",
            "_context",
            "_decision_trace",
            "source",
            "display",
            "revision",
        }
        assert all(
            forbidden.isdisjoint(message)
            for message in detail["request_body"]["messages"]
        )
    finally:
        await store.aclose()


@pytest.mark.asyncio
async def test_payload_logging_client_does_not_prepare_captured_request_twice(
    tmp_path: Path,
) -> None:
    store = PayloadLogStore.for_workspace(tmp_path)
    inner = _CountingCapturingLLM()
    client = PayloadLoggingLLMClient(inner, store)
    config = LLMRequestConfig(
        extra_headers=build_trace_headers("s1", "run-1", "root")
    )
    try:
        await client.complete([{"role": "user", "content": "hello"}], config=config)
        await store.aclose()

        assert inner.prepare_calls == 0
        [snapshot] = store.list_payloads("s1")
        detail = store.get_payload("s1", snapshot["id"])
        assert detail is not None
        assert detail["request_body"]["model"] == "provider-model"
    finally:
        await store.aclose()


@pytest.mark.asyncio
async def test_payload_logging_client_injects_current_session_header(tmp_path: Path) -> None:
    store = PayloadLogStore.for_workspace(tmp_path)
    inner = _ConfigCapturingLLM()
    client = PayloadLoggingLLMClient(inner, store)
    headers = build_trace_headers("s1", "run-1", "root")
    headers["X-Session-ID"] = "stale-session"
    try:
        await client.complete(
            [{"role": "user", "content": "hello"}],
            config=LLMRequestConfig(extra_headers=headers),
        )

        assert inner.config is not None
        assert inner.config.extra_headers == {"X-Session-ID": "s1"}
    finally:
        await store.aclose()


@pytest.mark.asyncio
async def test_payload_logging_client_skips_capture_without_session(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    store = PayloadLogStore.for_workspace(tmp_path)
    client = PayloadLoggingLLMClient(_CapturingLLM(), store)
    monkeypatch.setattr(
        "blade_agent.host.sessions.image_assets.reference_payload",
        lambda _body: pytest.fail("sessionless requests must not copy payloads"),
    )
    try:
        response = await client.complete([{"role": "user", "content": "hello"}])
        assert response["content"] == "ok"
        assert store.query_cache_stats(
            "2026-01-01T00:00:00+00:00",
            "2027-01-01T00:00:00+00:00",
        )["summary"]["total_requests"] == 0
    finally:
        await store.aclose()


@pytest.mark.asyncio
async def test_concurrent_blocks_share_session_drain(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    store = PayloadLogStore.for_workspace(tmp_path)
    drain_started = asyncio.Event()
    release_drain = asyncio.Event()
    drain_calls = 0

    async def controlled_drain(_session_id: str) -> None:
        nonlocal drain_calls
        drain_calls += 1
        drain_started.set()
        await release_drain.wait()

    monkeypatch.setattr(store, "close_session", controlled_drain)
    first = asyncio.create_task(store.block_session("s1"))
    await drain_started.wait()
    second = asyncio.create_task(store.block_session("s1"))
    await asyncio.sleep(0)

    assert drain_calls == 1
    assert not first.done()
    assert not second.done()

    release_drain.set()
    await asyncio.gather(first, second)
    await asyncio.sleep(0)
    assert "s1" not in store._drain_tasks


@pytest.mark.asyncio
async def test_cancelled_block_waits_for_shared_drain_and_keeps_other_block(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    store = PayloadLogStore.for_workspace(tmp_path)
    drain_started = asyncio.Event()
    release_drain = asyncio.Event()

    async def controlled_drain(_session_id: str) -> None:
        drain_started.set()
        await release_drain.wait()

    monkeypatch.setattr(store, "close_session", controlled_drain)
    first = asyncio.create_task(store.block_session("s1"))
    await drain_started.wait()
    second = asyncio.create_task(store.block_session("s1"))
    await asyncio.sleep(0)

    first.cancel()
    await asyncio.sleep(0)
    assert not first.done()
    assert not second.done()

    release_drain.set()
    with pytest.raises(asyncio.CancelledError):
        await first
    await second

    await store.unblock_session("s1")
    assert "s1" in store._blocked_sessions
    await store.unblock_session("s1")
    assert "s1" not in store._blocked_sessions


@pytest.mark.asyncio
async def test_payload_logging_client_excludes_cancelled_calls_from_stats(
    tmp_path: Path,
) -> None:
    store = PayloadLogStore.for_workspace(tmp_path)
    client = PayloadLoggingLLMClient(_CancelledLLM(), store)
    config = LLMRequestConfig(
        extra_headers=build_trace_headers("s1", "run-1", "root")
    )
    try:
        with pytest.raises(asyncio.CancelledError):
            await client.complete([{"role": "user", "content": "stop"}], config=config)
        await store.aclose()

        [summary] = store.list_payloads("s1")
        detail = store.get_payload("s1", summary["id"])
        assert detail is not None
        assert detail["error"] == "cancelled"
        stats = store.query_cache_stats(
            "2026-01-01T00:00:00+00:00",
            "2027-01-01T00:00:00+00:00",
        )
        assert stats["summary"]["total_requests"] == 0
    finally:
        await store.aclose()


@pytest.mark.asyncio
async def test_payload_logging_client_records_each_provider_attempt(tmp_path: Path) -> None:
    store = PayloadLogStore.for_workspace(tmp_path)
    client = PayloadLoggingLLMClient(_RetryingLLM(), store)
    config = LLMRequestConfig(
        extra_headers=build_trace_headers("s1", "run-1", "root")
    )
    try:
        await client.complete([{"role": "user", "content": "retry"}], config=config)
        await store.aclose()

        [snapshot] = store.list_payloads("s1")
        detail = store.get_payload("s1", snapshot["id"])
        assert detail is not None
        assert detail["request_body"]["attempt"] == 2
        stats = store.query_cache_stats(
            "2026-01-01T00:00:00+00:00",
            "2027-01-01T00:00:00+00:00",
        )
        assert stats["summary"]["total_requests"] == 2
        assert stats["summary"]["total_prompt_tokens"] == 8
        assert stats["summary"]["total_completion_tokens"] == 2
    finally:
        await store.aclose()


@pytest.mark.asyncio
async def test_payload_logging_client_records_sdk_transport_retry(tmp_path: Path) -> None:
    store = PayloadLogStore.for_workspace(tmp_path)
    client = PayloadLoggingLLMClient(_TransportRetryingLLM(), store)
    config = LLMRequestConfig(
        extra_headers=build_trace_headers("s1", "run-1", "root")
    )
    try:
        await client.complete([{"role": "user", "content": "retry"}], config=config)
        await store.aclose()

        raw = sqlite3.connect(str(tmp_path / ".sessions.db"))
        metrics = raw.execute(
            "SELECT error FROM llm_call_metrics ORDER BY rowid"
        ).fetchall()
        raw.close()
        assert metrics == [("provider transport retried",), (None,)]
    finally:
        await store.aclose()


def test_payload_summary_includes_chat_run_id(tmp_path: Path) -> None:
    store = PayloadLogStore.for_workspace(tmp_path)
    record = _record("s1", "hello")

    store._upsert_completed(record, None, 12, None)  # noqa: SLF001

    summaries = store.list_payloads("s1")
    assert summaries[0]["chat_run_id"] == "run-1"
    detail = store.get_payload("s1", record.id)
    assert detail is not None
    assert detail["chat_run_id"] == "run-1"


def test_store_backfills_recent_legacy_snapshots_into_metrics(tmp_path: Path) -> None:
    db_path = tmp_path / ".sessions.db"
    recent_at = datetime.now(timezone.utc).isoformat()
    expired_at = datetime.now(timezone.utc) - timedelta(days=31)
    raw = sqlite3.connect(str(db_path))
    raw.execute(
        """
        CREATE TABLE llm_payloads (
            id TEXT PRIMARY KEY, session_id TEXT NOT NULL,
            chat_run_id TEXT, seq INTEGER NOT NULL, model TEXT NOT NULL,
            request_body_json TEXT NOT NULL, response_summary_json TEXT,
            started_at TEXT NOT NULL, finished_at TEXT, duration_ms INTEGER,
            error TEXT, source TEXT, prompt_tokens INTEGER,
            completion_tokens INTEGER, cached_tokens INTEGER
        )
        """
    )
    raw.executemany(
        """
        INSERT INTO llm_payloads
        (id, session_id, chat_run_id, seq, model, request_body_json,
         started_at, finished_at, duration_ms, source, prompt_tokens,
         completion_tokens, cached_tokens)
        VALUES (?, 's1', 'run-1', ?, 'model-a', '{"messages": []}',
                ?, ?, 10, 'ui', 10, 2, 6)
        """,
        (
            ("recent-legacy-1", 1, recent_at, recent_at),
            ("recent-legacy-2", 2, recent_at, recent_at),
            ("expired-legacy", 3, expired_at.isoformat(), expired_at.isoformat()),
        ),
    )
    raw.commit()
    raw.close()

    store = PayloadLogStore.for_workspace(tmp_path)
    # 再开一次验证幂等，不能重复插入已经回填的指标。
    PayloadLogStore.for_workspace(tmp_path)

    now = datetime.now(timezone.utc)
    stats = store.query_cache_stats(
        (now - timedelta(days=1)).isoformat(),
        (now + timedelta(days=1)).isoformat(),
    )
    assert stats["summary"]["total_requests"] == 2
    assert stats["summary"]["cache_hit_rate"] == 60.0

    raw = sqlite3.connect(str(db_path))
    metrics = raw.execute("SELECT id FROM llm_call_metrics ORDER BY id").fetchall()
    snapshots = raw.execute("SELECT id FROM llm_payloads ORDER BY id").fetchall()
    raw.close()
    assert metrics == [("recent-legacy-1",), ("recent-legacy-2",)]
    assert snapshots == [("expired-legacy",)]


def test_replacement_snapshot_gets_new_identity(tmp_path: Path) -> None:
    store = PayloadLogStore.for_workspace(tmp_path)
    first = _record("s1", "first")
    store._upsert_completed(first, None, 12, None)  # noqa: SLF001
    annotation = store.create_annotation(
        first.id,
        anchor_text="first",
        comment="old snapshot",
    )
    assert annotation is not None

    replacement = PayloadRecord(
        id="replacement-id",
        session_id=first.session_id,
        chat_run_id="run-2",
        model=first.model,
        request_body={"messages": [{"role": "user", "content": "second"}]},
        started_at="2026-07-17T00:01:00+00:00",
    )
    store._upsert_completed(replacement, None, 10, None)  # noqa: SLF001

    assert store.get_payload("s1", first.id) is None
    assert store.get_payload("s1", replacement.id) is not None
    assert store.list_annotations(first.id) == []
    assert store.create_annotation(
        first.id,
        anchor_text="first",
        comment="stale page",
    ) is None


@pytest.mark.asyncio
async def test_payload_store_updates_response_and_purges_annotations(tmp_path: Path) -> None:
    store = PayloadLogStore.for_workspace(tmp_path)
    try:
        record = _record("s1", "hello")
        await store.enqueue_completed(
            record,
            PayloadResponseSummary(finish_reason="stop", usage={"total_tokens": 3}, content_len=5),
            12,
        )
        await store.aclose()

        with sqlite3.connect(tmp_path / ".sessions.db") as conn:
            node_id = conn.execute(
                "SELECT node_id FROM llm_call_metrics WHERE id = ?", (record.id,)
            ).fetchone()[0]
        assert node_id == db.get_host_id()

        payload = store.get_payload("s1", record.id)
        assert payload is not None
        assert payload["response_summary"]["finish_reason"] == "stop"
        annotation = store.create_annotation(
            record.id,
            message_index=0,
            anchor_text="hello",
            anchor_offset=0,
            anchor_length=5,
            comment="note",
        )
        assert annotation is not None

        await store.purge_session("s1")
        assert store.list_payloads("s1") == []
        assert store.list_annotations(record.id) == []
    finally:
        await store.aclose()


@pytest.mark.asyncio
async def test_purge_waits_for_inflight_write_and_prevents_recreation(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    store = PayloadLogStore.for_workspace(tmp_path)
    write_started = threading.Event()
    allow_write = threading.Event()
    original_apply = store._apply

    def delayed_apply(op: str, payload: Any) -> None:
        write_started.set()
        allow_write.wait(timeout=1)
        original_apply(op, payload)

    monkeypatch.setattr(store, "_apply", delayed_apply)
    try:
        record = _record("s1", "hello")
        await store.enqueue_completed(record, None, 12)
        assert await asyncio.to_thread(write_started.wait, 1)

        purge_task = asyncio.create_task(store.purge_session("s1"))
        await asyncio.sleep(0)
        assert not purge_task.done()

        allow_write.set()
        await purge_task
        await store.enqueue_completed(record, None, 12)

        assert "s1" not in store._queues
        assert store.list_payloads("s1") == []
        assert store.query_cache_stats(
            "2026-01-01T00:00:00+00:00",
            "2027-01-01T00:00:00+00:00",
        )["summary"]["total_requests"] == 0
    finally:
        allow_write.set()
        await store.aclose()


def test_session_delete_rolls_back_payload_purge_on_failure(tmp_path: Path) -> None:
    index = SessionIndex(tmp_path)
    index.create("s1", "active", user_id="u1")
    store = PayloadLogStore.for_workspace(tmp_path)
    store._upsert_completed(_record("s1", "hello"), None, 1, None)  # noqa: SLF001
    raw = sqlite3.connect(str(tmp_path / ".sessions.db"))
    raw.execute(
        """
        CREATE TRIGGER fail_session_delete
        BEFORE DELETE ON sessions
        BEGIN
            SELECT RAISE(ABORT, 'session delete failed');
        END
        """
    )
    raw.commit()
    raw.close()

    with pytest.raises(IntegrityError, match="session delete failed"):
        index.delete("s1")

    assert index.get("s1") is not None
    assert len(store.list_payloads("s1")) == 1
    assert store.query_cache_stats(
        "2026-01-01T00:00:00+00:00",
        "2027-01-01T00:00:00+00:00",
    )["summary"]["total_requests"] == 1


@pytest.mark.asyncio
async def test_close_session_cancels_worker(tmp_path: Path) -> None:
    store = PayloadLogStore.for_workspace(tmp_path)
    try:
        await store.enqueue_completed(_record("s1", "hello"), None, 12)
        task = store._workers["s1"]

        await store.close_session("s1")

        assert task.done()
        assert "s1" not in store._queues
        assert "s1" not in store._workers

        await store.close_session("missing")
    finally:
        await store.aclose()


@pytest.mark.asyncio
async def test_close_session_allows_reenqueue(tmp_path: Path) -> None:
    store = PayloadLogStore.for_workspace(tmp_path)
    try:
        await store.enqueue_completed(_record("s1", "first"), None, 12)
        first_task = store._workers["s1"]
        await store.close_session("s1")

        await store.enqueue_completed(_record("s1", "second"), None, 12)
        second_task = store._workers["s1"]
        await store.close_session("s1")

        assert first_task.done()
        assert second_task.done()
        assert first_task is not second_task
        assert [
            item["request_body"]["messages"][0]["content"]
            for item in (
                store.get_payload("s1", row["id"])
                for row in store.list_payloads("s1")
            )
            if item is not None
        ] == ["second"]
    finally:
        await store.aclose()


@pytest.mark.asyncio
async def test_idle_worker_exits_and_allows_reenqueue(tmp_path: Path) -> None:
    store = PayloadLogStore(
        tmp_path / ".sessions.db",
        worker_idle_timeout_s=0.01,
    )
    try:
        await store.enqueue_completed(_record("s1", "first"), None, 12)
        first_task = store._workers["s1"]
        await asyncio.wait_for(first_task, timeout=1)

        assert "s1" not in store._queues
        assert "s1" not in store._workers

        await store.enqueue_completed(_record("s1", "second"), None, 12)
        second_task = store._workers["s1"]
        await asyncio.wait_for(second_task, timeout=1)

        assert second_task is not first_task
        assert "s1" not in store._queues
        assert "s1" not in store._workers
        [payload] = store.list_payloads("s1")
        detail = store.get_payload("s1", payload["id"])
        assert detail is not None
        assert detail["request_body"]["messages"][0]["content"] == "second"
    finally:
        await store.aclose()


@pytest.mark.asyncio
async def test_payload_store_keeps_separate_child_agent_snapshots(tmp_path: Path) -> None:
    store = PayloadLogStore.for_workspace(tmp_path)
    try:
        await store.enqueue_completed(_record("s1", "root"), None, 1)
        await store.enqueue_completed(
            _record("s1", "child", loop_name="agent:12345678"),
            None,
            1,
        )
        await store.aclose()

        payloads = store.list_payloads("s1")
        assert [item["loop_name"] for item in payloads] == ["root", "agent:12345678"]
    finally:
        await store.aclose()


def test_cache_stats_are_scoped_to_session_owner(tmp_path: Path) -> None:
    index = SessionIndex(tmp_path)
    index.create("s1", "alice session", user_id="alice")
    index.create("s2", "bob session", user_id="bob")
    store = PayloadLogStore.for_workspace(tmp_path)
    summary = PayloadResponseSummary(
        finish_reason="stop",
        usage={"prompt_tokens": 10, "completion_tokens": 2},
        cached_tokens=4,
    )
    store._upsert_completed(_record("s1", "alice"), summary, 1, None)  # noqa: SLF001
    store._upsert_completed(_record("s2", "bob"), summary, 1, None)  # noqa: SLF001

    stats = store.query_cache_stats(
        "2026-01-01T00:00:00+00:00",
        "2027-01-01T00:00:00+00:00",
        user_id="alice",
    )

    assert stats["summary"]["total_requests"] == 1


def test_cache_stats_include_empty_intervals_without_inventing_cache_rates(tmp_path: Path) -> None:
    store = PayloadLogStore.for_workspace(tmp_path)
    summary = PayloadResponseSummary(
        finish_reason="stop",
        usage={"prompt_tokens": 10, "completion_tokens": 2},
        cached_tokens=4,
    )
    store._upsert_completed(_record("s1", "first"), summary, 1, None)  # noqa: SLF001
    store._upsert_completed(_record("s2", "last"), summary, 1, None)  # noqa: SLF001
    with sqlite3.connect(tmp_path / ".sessions.db") as conn:
        conn.execute(
            "UPDATE llm_call_metrics SET finished_at=? WHERE id=?",
            ("2026-09-23T00:30:00+00:00", "id-s1-first"),
        )
        conn.execute(
            "UPDATE llm_call_metrics SET finished_at=? WHERE id=?",
            ("2026-09-23T03:30:00+00:00", "id-s2-last"),
        )

    stats = store.query_cache_stats(
        "2026-09-23T00:00:00+00:00",
        "2026-09-23T04:00:00+00:00",
        interval="1h",
    )

    assert [bucket["total_requests"] for bucket in stats["timeseries"]] == [1, 0, 0, 1]
    assert [bucket["cache_hit_rate"] for bucket in stats["timeseries"]] == [
        40.0, None, None, 40.0,
    ]
    assert stats["summary"]["total_requests"] == 2


@pytest.mark.asyncio
async def test_snapshot_cleanup_keeps_call_metrics(tmp_path: Path) -> None:
    store = PayloadLogStore.for_workspace(tmp_path)
    await store.enqueue_completed(_record("s1", "hello"), None, 1)
    await store.close_session("s1")

    await store.purge_snapshots("s1")

    assert store.list_payloads("s1") == []
    stats = store.query_cache_stats(
        "2026-01-01T00:00:00+00:00",
        "2027-01-01T00:00:00+00:00",
    )
    assert stats["summary"]["total_requests"] == 1


@pytest.mark.asyncio
async def test_snapshot_cleanup_rechecks_stale_session(tmp_path: Path) -> None:
    index = SessionIndex(tmp_path)
    session = index.create("s1", "stale", user_id="u1")
    raw = sqlite3.connect(str(tmp_path / ".sessions.db"))
    raw.execute(
        "UPDATE sessions SET updated_at=? WHERE id=?",
        ("2026-05-20T00:00:00+00:00", session.id),
    )
    raw.commit()
    raw.close()
    cutoff = session.updated_at.replace(year=2026, month=5, day=25)
    assert index.find_stale_unpinned(cutoff) == ["s1"]

    store = PayloadLogStore.for_workspace(tmp_path)
    store._upsert_completed(_record("s1", "hello"), None, 1, None)  # noqa: SLF001
    index.update_intent("s1", "active again")

    purged = await store.purge_snapshots_if_stale("s1", cutoff.isoformat())

    assert purged is False
    assert len(store.list_payloads("s1")) == 1


def test_session_index_finds_stale_unpinned_sessions(tmp_path: Path) -> None:
    index = SessionIndex(tmp_path)
    old = index.create("old", "old", user_id="u1")
    pinned = index.create("pinned", "pinned", user_id="u1")
    fresh = index.create("fresh", "fresh", user_id="u1")
    index.set_pinned(pinned.id, True)
    raw = sqlite3.connect(str(tmp_path / ".sessions.db"))
    raw.execute(
        "UPDATE sessions SET updated_at=? WHERE id IN (?, ?)",
        ("2026-05-20T00:00:00+00:00", old.id, pinned.id),
    )
    raw.execute(
        "UPDATE sessions SET updated_at=? WHERE id=?",
        ("2026-05-27T00:00:00+00:00", fresh.id),
    )
    raw.commit()
    raw.close()

    stale = index.find_stale_unpinned(
        old.updated_at.replace(year=2026, month=5, day=25)
    )
    assert stale == ["old"]


def test_sqlite_payload_upgrade_has_one_owner_even_with_stale_marker(tmp_path: Path, monkeypatch) -> None:
    from concurrent.futures import ThreadPoolExecutor
    import threading
    from blade_agent.host import db, worker_roles, _legacy_sqlite

    path = tmp_path / ".sessions.db"
    db.get_sessionmaker(path)
    db.dispose_all()
    with sqlite3.connect(path) as connection:
        connection.execute("ALTER TABLE llm_call_metrics DROP COLUMN stream_duration_ms")
        connection.execute("DROP TABLE alembic_version")
    marker = worker_roles._marker_path(tmp_path, "sqlite-alembic-schema")
    marker.write_text('{"fingerprint":"old-head","path":"stale"}')
    owner_thread = threading.get_ident()
    waiting = threading.Event()
    prepared_by = []
    bootstrap = _legacy_sqlite.legacy_sqlite_bootstrap
    read_marker = worker_roles._read_marker
    def tracked_bootstrap(connection, host_id):
        prepared_by.append(threading.get_ident())
        bootstrap(connection, host_id)
    def tracked_marker(path):
        waiting.set()
        return read_marker(path)
    monkeypatch.setattr(_legacy_sqlite, "legacy_sqlite_bootstrap", tracked_bootstrap)
    monkeypatch.setattr(worker_roles, "is_multi_worker", lambda: True)
    monkeypatch.setattr(worker_roles, "is_daemon_worker", lambda: threading.get_ident() == owner_thread)
    monkeypatch.setattr(worker_roles, "_POLL_SECONDS", .001)
    monkeypatch.setattr(worker_roles, "_read_marker", tracked_marker)
    with ThreadPoolExecutor(max_workers=3) as pool:
        peers = [pool.submit(db.prepare_sqlite_schema, path) for _ in range(3)]
        assert waiting.wait(timeout=2)
        db.prepare_sqlite_schema(path)
        for peer in peers:
            peer.result(timeout=5)
    assert len(prepared_by) == 1
    with sqlite3.connect(path) as connection:
        assert "stream_duration_ms" in {row[1] for row in connection.execute("PRAGMA table_info(llm_call_metrics)")}
