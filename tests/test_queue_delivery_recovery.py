"""Queue ownership survives rejected, uncertain and already-consumed delivery."""
from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from blade_agent.host.runner_port import (
    RunDeliveryError, RunDeliveryRejected, RunObservationError,
    RunRejectedError, RunResult, RunState, RunTicket,
)
from blade_agent.server import chat_room_agents, deps
from blade_agent.server import socketio_chat_handlers as handlers
from blade_agent.server.session_message_queue import (
    SessionMessageQueueService, SessionMessageQueueStore,
)
from tests.test_s1_socket_business_entry import entry as entry


@pytest.fixture
def queue(tmp_path):
    return SessionMessageQueueService(SessionMessageQueueStore(tmp_path / "queue.db"))


def bind_sender(queue, sender, *, active=True):
    queue.set_run_active_resolver(AsyncMock(return_value=active))
    queue.set_runner_delivery(AsyncMock(return_value="r1" if active else None), sender)


@pytest.mark.asyncio
async def test_room_notification_has_owner_after_observed_run_finishes(queue, monkeypatch):
    engine = SimpleNamespace(runner=SimpleNamespace(state=AsyncMock(
        return_value=RunState("s", "old", "running"),
    )), chat=AsyncMock())
    bind_sender(queue, AsyncMock(), active=False)
    starter = AsyncMock(return_value={"status": "accepted"})
    queue.set_run_starter(starter)
    monkeypatch.setattr(deps, "get_engine", lambda: engine)
    monkeypatch.setattr(deps, "get_session_message_queue", lambda: queue)
    monkeypatch.setattr(chat_room_agents, "_announce_members", AsyncMock())
    member = SimpleNamespace(id="m", session_id="s", display_name="helper")
    room = SimpleNamespace(list_members=Mock(return_value=[member]), set_builtin_ingested_seq=Mock())
    views = [{"seq": 7, "author": {"display_name": "Alice"}, "text": "check this"}]
    await chat_room_agents._engage(room, "room", member, views)
    await asyncio.gather(*tuple(queue._dispatch_tasks))
    room.set_builtin_ingested_seq.assert_called_once_with("m", 7)
    starter.assert_awaited_once()
    claim = starter.await_args.kwargs["queued_item"]
    assert claim.content == chat_room_agents._room_message(member, views)
    assert queue.store.item("s", claim.id).status == "claimed"
    assert starter.await_args.args[1]["message"] == claim.content
    engine.chat.assert_not_awaited()


@pytest.mark.asyncio
async def test_explicit_supplement_rejection_restores_editable_pending(queue):
    item = (await queue.enqueue("s", "original", dispatch=False)).items[0]
    sender = AsyncMock(side_effect=RunDeliveryRejected(RunTicket("s", "r1")))
    bind_sender(queue, sender)
    with pytest.raises(RunDeliveryRejected):
        await queue.deliver("s", item.id, expected_version=item.version)
    pending = queue.store.item("s", item.id)
    assert pending.status == "pending" and pending.target_run_id is None
    updated = queue.store.update_content("s", item.id, expected_version=pending.version, content="edited")
    queue.store.cancel("s", item.id, expected_version=updated.items[0].version)
    assert queue.store.item("s", item.id).status == "cancelled"


@pytest.mark.asyncio
async def test_uncertain_supplement_retries_same_payload_during_active_run(queue):
    item = (await queue.enqueue("s", "original", dispatch=False)).items[0]
    sender = AsyncMock(side_effect=[OSError("reply lost"), None])
    bind_sender(queue, sender)
    with pytest.raises(OSError):
        await queue.deliver("s", item.id, expected_version=item.version)
    uncertain = queue.store.item("s", item.id)
    assert uncertain.status == "delivering" and uncertain.error
    await queue.dispatch_next("s")
    assert [call.args for call in sender.await_args_list] == [("s", "r1", item.id, "original")] * 2
    assert queue.store.item("s", item.id).status == "delivering"
    assert queue.store.item("s", item.id).error is None
    # A confirmed enqueue waits for a receipt; each tick must not add commands.
    await queue.dispatch_next("s")
    assert sender.await_count == 2
    assert queue.store.consume_supplements("s", "r1") == ["original"]


@pytest.mark.asyncio
async def test_rejected_retry_cannot_undo_an_earlier_uncertain_send(queue):
    item = (await queue.enqueue("s", "original", dispatch=False)).items[0]
    sender = AsyncMock(side_effect=[OSError("reply lost"), RunDeliveryRejected(RunTicket("s", "r1")), None])
    bind_sender(queue, sender)
    with pytest.raises(OSError):
        await queue.deliver("s", item.id, expected_version=item.version)
    await queue.dispatch_next("s")
    assert queue.store.item("s", item.id).status == "delivering"
    assert queue.store.item("s", item.id).error
    await queue.dispatch_next("s")
    assert queue.store.item("s", item.id).error is None
    assert sender.await_count == 3
    assert {call.args[2] for call in sender.await_args_list} == {item.id}


@pytest.mark.asyncio
@pytest.mark.parametrize("winner", ["receipt", "new-claim"])
async def test_failed_send_cannot_overwrite_a_receipt_or_new_owner(queue, winner):
    item = (await queue.enqueue("s", "original", dispatch=False)).items[0]
    won = []

    async def send(*args):
        if winner == "receipt":
            queue.store.consume_supplements("s", "r1")
        else:
            queue.store.release_deliveries("s", "r1")
            queue.store.claim_next("s")
        won.append(queue.store.item("s", item.id))
        raise RunDeliveryRejected(RunTicket("s", "r1"))

    bind_sender(queue, send)
    with pytest.raises(RunDeliveryRejected):
        await queue.deliver("s", item.id, expected_version=item.version)
    assert queue.store.item("s", item.id) == won[0]


@pytest.mark.asyncio
async def test_reconcile_consumes_uncertain_send_before_retry(queue):
    item = (await queue.enqueue("s", "original", dispatch=False)).items[0]
    sender = AsyncMock(side_effect=OSError("reply lost"))
    bind_sender(queue, sender)
    with pytest.raises(OSError):
        await queue.deliver("s", item.id, expected_version=item.version)

    async def reconcile(sid):
        queue.store.consume_supplements(sid, "r1")

    queue.set_runner_delivery(AsyncMock(return_value="r1"), sender, reconcile)
    await queue.dispatch_next("s")
    sender.assert_awaited_once()
    assert queue.store.item("s", item.id).status == "consumed"


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["prepare", "rejected", "full", "delivery", "observe"])
async def test_claimed_socket_failure_recovers_only_its_durable_attempt(entry, queue, monkeypatch, failure):
    monkeypatch.setattr(handlers, "get_session_message_queue", lambda: queue)
    queue.set_run_starter(entry.handle)
    queue.set_run_active_resolver(AsyncMock(return_value=False))
    failures = {
        "prepare": lambda ticket: ValueError("invalid preparation"),
        "rejected": RunRejectedError,
        "full": RunDeliveryRejected,
        "delivery": lambda ticket: RunDeliveryError(ticket, OSError("reply lost")),
        "observe": lambda ticket: RunObservationError(ticket, OSError("observer offline")),
    }

    async def fail(sid, message, **kwargs):
        assert kwargs["input_command_id"] == item.id
        raise failures[failure](RunTicket(sid, kwargs["run_id"]))

    entry.engine._chat = AsyncMock(side_effect=fail)
    item = (await queue.enqueue("s", "original", dispatch=False)).items[0]
    claimed = await queue.dispatch_next("s")
    task = entry.background["s"]
    await task
    row = queue.store.item("s", item.id)
    assert entry.engine._chat.await_args.kwargs["run_id"] == claimed.execution_id
    assert row.status == ("claimed" if failure in {"delivery", "observe"} else "pending")
    assert row.error
    assert queue.store.snapshot("s").paused is (failure not in {"delivery", "observe"})
    assert not any(call.args[0] == "chat:end" for call in entry.sio.emit.call_args_list)
    entry.engine.stop.assert_not_called()
    entry.engine.session_manager.index.update_status.assert_not_called()
    if failure in {"delivery", "observe"}:
        entry.engine._chat.side_effect = None
        entry.engine._chat.return_value = RunResult(status="completed", finish_reason="stop")
        await queue.dispatch_next("s")
        await entry.background["s"]
        assert entry.engine._chat.await_args.kwargs["run_id"] == claimed.execution_id
        assert entry.engine._chat.await_args.kwargs["input_command_id"] == item.id
        assert queue.store.item("s", item.id).status == "consumed"


@pytest.mark.asyncio
async def test_claim_observer_cancel_keeps_runner_owner(entry, queue, monkeypatch):
    monkeypatch.setattr(handlers, "get_session_message_queue", lambda: queue)
    queue.set_run_starter(entry.handle)
    queue.set_run_active_resolver(AsyncMock(return_value=False))
    entered = asyncio.Event()

    async def observe(*args, **kwargs):
        entered.set()
        await asyncio.Future()

    entry.engine._chat = AsyncMock(side_effect=observe)
    item = (await queue.enqueue("s", "original", dispatch=False)).items[0]
    claim = await queue.dispatch_next("s")
    await entered.wait()
    task = entry.background["s"]
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert queue.store.item("s", item.id) == claim
    entry.engine.stop.assert_not_called()
    assert not any(call.args[0] == "chat:end" for call in entry.sio.emit.call_args_list)


@pytest.mark.asyncio
@pytest.mark.parametrize("winner", ["receipt", "new-claim"])
async def test_stale_claim_failure_cannot_requeue_or_pause_a_later_owner(queue, winner):
    item = (await queue.enqueue("s", "original", dispatch=False)).items[0]
    old = queue.store.claim_next("s")
    if winner == "receipt":
        queue.store.finish_claim("s", item.id)
    else:
        queue.store.recover_attempt(old, error="", rejected=True)
        queue.store.claim_next("s")
    current = queue.store.item("s", item.id)
    revision = queue.store.snapshot("s").revision
    await queue.recover_claim(old, RunRejectedError(RunTicket("s", old.execution_id)))
    assert queue.store.item("s", item.id) == current
    assert queue.store.snapshot("s").revision == revision
    assert not queue.store.snapshot("s").paused


@pytest.mark.asyncio
async def test_notification_waits_durably_when_a_second_run_wins_admission(queue, monkeypatch):
    bind_sender(queue, AsyncMock(), active=False)
    queue.set_run_active_resolver(AsyncMock(side_effect=[True, False]))
    starter = AsyncMock(return_value={"status": "accepted"})
    queue.set_run_starter(starter)
    monkeypatch.setattr(deps, "get_session_message_queue", lambda: queue)
    await deps.append_pending_user_message("s", "notification")
    await asyncio.gather(*tuple(queue._dispatch_tasks))
    starter.assert_not_awaited()
    pending = queue.store.snapshot("s").items[0]
    assert pending.status == "pending" and pending.content == "notification"
    claim = await queue.dispatch_next("s")
    assert claim.id == pending.id
    starter.assert_awaited_once()


@pytest.mark.asyncio
async def test_adapter_precheck_busy_does_not_reject_an_uncertain_earlier_delivery(queue):
    from blade_agent.server.runner_adapter import RunnerAdapter
    from blade_agent.host.runner_port import RunnerRequest

    item = (await queue.enqueue("s", "original", dispatch=False)).items[0]
    claim = queue.store.claim_next("s")
    await queue.recover_claim(claim, RunDeliveryError(RunTicket("s", claim.execution_id), OSError("reply lost")))
    uncertain = queue.store.item("s", item.id)
    retry = queue.store.retry_failed_attempt(uncertain)
    adapter = RunnerAdapter(object(), object(), SimpleNamespace(request=AsyncMock(return_value={
        "status": "running", "run_id": claim.execution_id, "busy": True,
    })), object())
    with pytest.raises(RuntimeError) as busy:
        await adapter.submit(RunnerRequest("s", "u", {"message": "original"}, run_id=claim.execution_id))
    await queue.recover_claim(retry, busy.value)
    assert queue.store.item("s", item.id).status == "claimed"
    assert not queue.store.snapshot("s").paused
    await queue.finish_claim("s", item.id)
    assert queue.store.item("s", item.id).status == "consumed"
    assert queue.store.claim_next("s") is None
