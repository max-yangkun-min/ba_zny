"""Notification delivery keeps SQL off-loop and drains a started attempt on cancel."""
from __future__ import annotations

import asyncio
from contextlib import contextmanager
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import sqlalchemy as sa

from blade_agent.host import db
from blade_agent.host.runner_port import RunDeliveryRejected, RunTicket
from blade_agent.server.session_message_queue import (
    QueueConflict, SessionMessageQueueService, SessionMessageQueueStore,
)


@pytest.fixture
def queue(tmp_path):
    store = SessionMessageQueueStore(tmp_path / "queue.db")
    # Initialize the real schema before observing delivery SQL.
    store.snapshot("s")
    return SessionMessageQueueService(store)


@contextmanager
def off_loop_sql(queue, before=None):
    loop_thread = threading.get_ident()
    engine = db.get_engine(queue.store._db_path)
    statements = []

    def observe(conn, cursor, statement, parameters, context, executemany):
        assert threading.get_ident() != loop_thread, "delivery SQL blocked the event loop"
        statements.append(statement)
        if before is not None:
            before()

    sa.event.listen(engine, "before_cursor_execute", observe)
    try:
        yield statements
    finally:
        sa.event.remove(engine, "before_cursor_execute", observe)


@pytest.mark.asyncio
@pytest.mark.parametrize("path", ["no-run", "channel", "deliver"])
async def test_delivery_queries_and_transition_leave_event_loop(queue, path):
    item = queue.store.enqueue("s", "notification", client_request_id="request").items[0]
    entered, release = asyncio.Event(), threading.Event()
    loop = asyncio.get_running_loop()
    loop_thread = threading.get_ident()
    sent = []
    broadcasts = []

    async def send(*args):
        assert threading.get_ident() == loop_thread
        sent.append(args)

    async def broadcast(snapshot):
        assert threading.get_ident() == loop_thread
        broadcasts.append(snapshot)

    queue.set_runner_delivery(AsyncMock(return_value=None if path == "no-run" else "r1"), send)
    queue._request_context = SimpleNamespace(exists=AsyncMock(return_value=path == "channel"))
    queue.set_broadcaster(broadcast)

    def hold_query():
        if not release.is_set():
            loop.call_soon_threadsafe(entered.set)
            assert release.wait(3), "test did not release SQL"

    with off_loop_sql(queue, hold_query) as statements:
        task = asyncio.create_task(queue.deliver("s", item.id, expected_version=item.version))
        try:
            await asyncio.wait_for(entered.wait(), 1)
            # This coroutine is running while a real SQL query is blocked.
            assert not task.done()
        finally:
            release.set()
            if path == "deliver":
                snapshot = await task
                assert snapshot.items[0].status == "delivering"
            else:
                with pytest.raises(QueueConflict):
                    await task
    assert any(statement.startswith("SELECT") for statement in statements)
    if path == "deliver":
        assert any(statement.startswith("UPDATE") for statement in statements)
        assert sent == [("s", "r1", item.id, "notification")]
        assert len(broadcasts) == 1
    else:
        assert sent == broadcasts == []
        assert queue.store.item("s", item.id) == item


@pytest.mark.asyncio
async def test_delivery_keeps_version_check_after_off_loop_item_read(queue):
    item = queue.store.enqueue("s", "old", client_request_id="request").items[0]
    sender = AsyncMock()
    queue.set_runner_delivery(AsyncMock(return_value="r1"), sender)

    async def context_exists(*args):
        await asyncio.to_thread(queue.store.update_content, "s", item.id,
                                expected_version=item.version, content="edited")
        return False

    queue._request_context = SimpleNamespace(exists=context_exists)
    with off_loop_sql(queue):
        with pytest.raises(QueueConflict) as conflict:
            await queue.deliver("s", item.id, expected_version=item.version)
    sender.assert_not_awaited()
    current = conflict.value.snapshot.items[0]
    assert current.content == "edited" and current.version == item.version + 1
    assert current.status == "pending" and current.target_run_id is None


@pytest.mark.asyncio
@pytest.mark.timeout(10)
@pytest.mark.parametrize("outcome", ["accepted", "unknown", "rejected", "receipt"])
async def test_notification_cancel_after_commit_completes_send_or_exact_compensation(queue, monkeypatch, outcome):
    loop = asyncio.get_running_loop()
    loop_thread = threading.get_ident()
    committed, release = asyncio.Event(), threading.Event()
    sending, finish_send = asyncio.Event(), asyncio.Event()
    deliver = queue.store.deliver
    sent = []
    receipt = []
    attempts = []

    def commit_then_hold(*args, **kwargs):
        snapshot = deliver(*args, **kwargs)
        attempts.append(snapshot.items[0])
        if outcome == "receipt":
            queue.store.consume_supplements("s", "r1")
            snapshot = queue.store.snapshot("s")
            receipt.append(snapshot)
        # The real transaction is committed; the coroutine still lacks its
        # result, exactly the new cancellation window introduced by to_thread.
        loop.call_soon_threadsafe(committed.set)
        assert release.wait(5), "test did not release the committed delivery"
        return snapshot

    async def send(*args):
        assert threading.get_ident() == loop_thread
        sent.append(args)
        sending.set()
        await finish_send.wait()
        if len(sent) > 1 or outcome == "accepted":
            return
        if outcome == "rejected":
            raise RunDeliveryRejected(RunTicket("s", "r1"))
        raise OSError("reply lost")

    monkeypatch.setattr(queue.store, "deliver", commit_then_hold)
    queue.set_runner_delivery(AsyncMock(return_value="r1"), send)
    with off_loop_sql(queue):
        task = asyncio.create_task(queue.append_notification("s", "通知🙂"))
        try:
            # Wait for the intended cancellation window, not an incidental
            # one-second SQL/worker scheduling budget on a shared CI host.
            await committed.wait()
            before = await asyncio.to_thread(queue.store.snapshot, "s")
            item = attempts[0]
            assert item.status == "delivering" and item.error is None
            assert before.items == ([] if outcome == "receipt" else [item])
            assert sent == []
            task.cancel()
            await asyncio.sleep(0)
            task.cancel()
            await asyncio.sleep(0)
            assert not task.done()
            release.set()
            await sending.wait()
            task.cancel()
            await asyncio.sleep(0)
            task.cancel()
            await asyncio.sleep(0)
            assert not task.done()
        finally:
            release.set()
            finish_send.set()
            with pytest.raises(asyncio.CancelledError):
                await task
        after = await asyncio.to_thread(queue.store.item, "s", item.id)
        assert sent == [("s", "r1", item.id, "通知🙂")]
        if outcome == "accepted":
            assert after == item
            await queue.dispatch_next("s")
            assert len(sent) == 1
        elif outcome == "unknown":
            assert after.status == "delivering" and after.error
            assert after.version == item.version + 1
            await queue.dispatch_next("s")
            await queue.dispatch_next("s")
            assert sent == [("s", "r1", item.id, "通知🙂")] * 2
            retried = await asyncio.to_thread(queue.store.item, "s", item.id)
            assert retried.status == "delivering" and retried.error is None
        elif outcome == "rejected":
            assert after.status == "pending" and after.target_run_id is None
            assert after.error and after.version == item.version + 1
        else:
            assert after.status == "consumed" and after.error is None
            current = await asyncio.to_thread(queue.store.snapshot, "s")
            assert current == receipt[0]  # Late failure cannot even bump revision.
