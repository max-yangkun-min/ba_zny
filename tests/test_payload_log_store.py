from __future__ import annotations

import asyncio
import sqlite3
from pathlib import Path

import pytest

from blade_agent.host.sessions import PayloadLogStore, PayloadRecord, PayloadResponseSummary
from blade_agent.host.sessions.index import SessionIndex


def _record(session_id: str, text: str) -> PayloadRecord:
    return PayloadRecord(
        id=f"id-{session_id}-{text}",
        session_id=session_id,
        chat_run_id="run-1",
        model="model-a",
        request_body={"messages": [{"role": "user", "content": text}], "tools": []},
        started_at="2026-05-27T00:00:00+00:00",
    )


@pytest.mark.asyncio
async def test_payload_store_preserves_fifo_per_session(tmp_path: Path) -> None:
    store = PayloadLogStore.for_workspace(tmp_path)
    try:
        await asyncio.gather(
            store.enqueue(_record("s1", "a")),
            store.enqueue(_record("s2", "x")),
            store.enqueue(_record("s1", "b")),
            store.enqueue(_record("s2", "y")),
        )
        await store.aclose()

        assert [
            item["request_body"]["messages"][0]["content"]
            for item in (
                store.get_payload("s1", row["id"])
                for row in store.list_payloads("s1")
            )
            if item is not None
        ] == ["a", "b"]
        assert [row["seq"] for row in store.list_payloads("s1")] == [1, 2]
        assert [row["seq"] for row in store.list_payloads("s2")] == [1, 2]
    finally:
        await store.aclose()


def test_payload_summary_includes_chat_run_id(tmp_path: Path) -> None:
    store = PayloadLogStore.for_workspace(tmp_path)
    record = _record("s1", "hello")

    store._apply("insert", record)  # noqa: SLF001

    summaries = store.list_payloads("s1")
    assert summaries[0]["chat_run_id"] == "run-1"
    detail = store.get_payload("s1", record.id)
    assert detail is not None
    assert detail["chat_run_id"] == "run-1"


@pytest.mark.asyncio
async def test_payload_store_updates_response_and_purges_annotations(tmp_path: Path) -> None:
    store = PayloadLogStore.for_workspace(tmp_path)
    try:
        record = _record("s1", "hello")
        await store.enqueue(record)
        await store.enqueue_response(
            "s1",
            record.id,
            PayloadResponseSummary(finish_reason="stop", usage={"total_tokens": 3}, content_len=5),
            12,
        )
        await store.aclose()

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
async def test_close_session_cancels_worker(tmp_path: Path) -> None:
    store = PayloadLogStore.for_workspace(tmp_path)
    try:
        await store.enqueue(_record("s1", "hello"))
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
        await store.enqueue(_record("s1", "first"))
        first_task = store._workers["s1"]
        await store.close_session("s1")

        await store.enqueue(_record("s1", "second"))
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
        ] == ["first", "second"]
    finally:
        await store.aclose()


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
