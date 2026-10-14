"""会话消息队列的状态机、并发约束与运行接续（issue #2529）。

只覆盖真实会出错的边界：入队幂等、乐观并发冲突、原子领取、补充只被当前运行消费、
停止后的暂停、重启恢复。文案与常量不加测试。
"""

from __future__ import annotations

import asyncio
import os
import time

import pytest

from blade_agent.host.sessions.manager import SessionManager
from blade_agent.host.sessions.channel_context import ChannelContext
from blade_agent.server import deps
from blade_agent.server.session_message_queue import (
    PAUSE_REASON_RUN_UNKNOWN,
    PAUSE_REASON_SERVER_RESTART,
    PAUSE_REASON_USER_STOP,
    QueueConflict,
    SessionMessageQueueService,
    SessionMessageQueueStore,
    clear_active_chat_run,
    register_active_chat_run,
)

async def wait_until(predicate, timeout=2.0):
    async with asyncio.timeout(timeout):
        while not predicate():
            await asyncio.sleep(0.01)
    return True


SESSION = "session01"


def channel_context(text: str) -> ChannelContext:
    return ChannelContext(channel="飞书", chat_type="group", chat_name=text, account_user_id="owner")


@pytest.fixture
def store(tmp_path) -> SessionMessageQueueStore:
    return SessionMessageQueueStore(tmp_path / "session-message-queue.db")


@pytest.fixture
def service(store: SessionMessageQueueStore) -> SessionMessageQueueService:
    return SessionMessageQueueService(store)


def _contents(snapshot) -> list[tuple[str, str]]:
    return [(item.content, item.status) for item in snapshot.items]


def test_enqueue_keeps_order_and_deduplicates_by_request_id(
    store: SessionMessageQueueStore,
) -> None:
    store.enqueue(SESSION, "B")
    store.enqueue(SESSION, "C")
    snapshot = store.enqueue(SESSION, "D", client_request_id="req-1")

    assert _contents(snapshot) == [("B", "pending"), ("C", "pending"), ("D", "pending")]
    assert [item.position for item in snapshot.items] == [0, 1, 2]

    # 同一条消息重试（同一个请求标识）只产生一个条目，正文以第一次为准。
    repeated = store.enqueue(SESSION, "D-again", client_request_id="req-1")
    assert _contents(repeated) == _contents(snapshot)
    assert repeated.revision == snapshot.revision


def test_only_pending_items_can_be_edited(store: SessionMessageQueueStore) -> None:
    snapshot = store.enqueue(SESSION, "B")
    item = snapshot.items[0]

    edited = store.update_content(
        SESSION, item.id, expected_version=item.version, content="B2"
    )
    assert _contents(edited) == [("B2", "pending")]
    assert edited.items[0].version == item.version + 1

    with pytest.raises(QueueConflict):
        store.update_content(
            SESSION, item.id, expected_version=item.version, content="B3"
        )

    # 立即补充之后不再是"尚未开始"，不允许继续按等待消息编辑。
    register_active_chat_run(SESSION, "run_A")
    try:
        delivered = store.deliver(
            SESSION,
            edited.items[0].id,
            expected_version=edited.items[0].version,
            target_run_id="run_A",
        )
        assert _contents(delivered) == [("B2", "delivering")]
        with pytest.raises(QueueConflict):
            store.update_content(
                SESSION,
                delivered.items[0].id,
                expected_version=delivered.items[0].version,
                content="B4",
            )
        with pytest.raises(QueueConflict):
            store.cancel(SESSION, delivered.items[0].id)
    finally:
        clear_active_chat_run(SESSION, "run_A")


@pytest.mark.asyncio
async def test_cancelled_queue_item_clears_its_request_context(
    store: SessionMessageQueueStore, tmp_path,
) -> None:
    manager = SessionManager(tmp_path / "workspace")
    # These tests exercise channel-context persistence, not the history transport.
    manager.set_history_writer(lambda sid, operation, payload: {
        "record": {**payload["write"]["record"], "log_seq": 1},
    })
    manager.create_session(SESSION, "飞书会话")
    manager.write_channel_context(SESSION, "request-1", channel_context("飞书会话"))
    service = SessionMessageQueueService(store, request_context=deps._SessionRequestContext(manager))
    item = (await service.enqueue(SESSION, "不再发送", client_request_id="request-1")).items[0]
    await service.cancel(SESSION, item.id, expected_version=item.version)
    assert manager.read_channel_context(SESSION, "request-1") is None


@pytest.mark.asyncio
async def test_channel_queue_item_cannot_be_delivered_into_another_run(
    store: SessionMessageQueueStore, tmp_path,
) -> None:
    manager = SessionManager(tmp_path / "workspace")
    # These tests exercise channel-context persistence, not the history transport.
    manager.set_history_writer(lambda sid, operation, payload: {
        "record": {**payload["write"]["record"], "log_seq": 1},
    })
    manager.create_session(SESSION, "飞书会话")
    manager.write_channel_context(SESSION, "channel-request", channel_context("飞书会话"))
    service = SessionMessageQueueService(store, request_context=deps._SessionRequestContext(manager))
    register_active_chat_run(SESSION, "run_A")
    try:
        channel = (await service.enqueue(SESSION, "飞书消息", client_request_id="channel-request")).items[0]
        with pytest.raises(QueueConflict, match="下一轮单独处理"):
            await service.deliver(SESSION, channel.id, expected_version=channel.version)
        assert getattr(service.store.item(SESSION, channel.id), "status", None) == "pending"
        ordinary = (await service.enqueue(SESSION, "普通消息", client_request_id="ordinary-request")).items[1]
        await service.deliver(SESSION, ordinary.id, expected_version=ordinary.version)
        assert getattr(service.store.item(SESSION, ordinary.id), "status", None) == "delivering"
    finally:
        clear_active_chat_run(SESSION, "run_A")


@pytest.mark.asyncio
async def test_queued_channel_context_survives_prewrite_expiry(
    store: SessionMessageQueueStore, tmp_path,
) -> None:
    manager = SessionManager(tmp_path / "workspace")
    # These tests exercise channel-context persistence, not the history transport.
    manager.set_history_writer(lambda sid, operation, payload: {
        "record": {**payload["write"]["record"], "log_seq": 1},
    })
    manager.create_session(SESSION, "飞书会话")
    manager.write_channel_context(SESSION, "channel-request", channel_context("飞书群前文"))
    service = SessionMessageQueueService(store, request_context=deps._SessionRequestContext(manager))
    item = (await service.enqueue(
        SESSION, "飞书消息", client_request_id="channel-request", dispatch=False,
    )).items[0]
    context_path = manager._channel_context_path(SESSION, "channel-request")
    old = time.time() - 25 * 60 * 60
    os.utime(context_path, (old, old))
    manager.write_channel_context(SESSION, "another-request", channel_context("另一条消息"))
    assert manager.read_channel_context(SESSION, "channel-request") == channel_context("飞书群前文")

    register_active_chat_run(SESSION, "run_A")
    try:
        with pytest.raises(QueueConflict, match="下一轮单独处理"):
            await service.deliver(SESSION, item.id, expected_version=item.version)
    finally:
        clear_active_chat_run(SESSION, "run_A")
    claimed = service.store.claim_next(SESSION)
    assert claimed is not None
    manager.write_channel_context(SESSION, "channel-request", channel_context("重试后的飞书群前文"))
    retry = await service.enqueue(
        SESSION, "重复消息", client_request_id="channel-request", dispatch=False,
    )
    assert retry.items == []
    assert manager.read_channel_context(SESSION, "channel-request") == channel_context("重试后的飞书群前文")
    assert manager.consume_channel_context(SESSION, "channel-request") == channel_context("重试后的飞书群前文")
    assert manager.read_channel_context(SESSION, "channel-request") == channel_context("重试后的飞书群前文")
    service.store.release_claimed(SESSION)
    assert manager.read_channel_context(SESSION, "channel-request") == channel_context("重试后的飞书群前文")
    claimed_again = service.store.claim_next(SESSION)
    assert claimed_again is not None
    await service.finish_claim(SESSION, claimed_again.id)
    assert manager.read_channel_context(SESSION, "channel-request") is None
    manager.write_channel_context(SESSION, "channel-request", channel_context("重试的前文"))
    snapshot = await service.enqueue(
        SESSION, "重复消息", client_request_id="channel-request", dispatch=False,
    )
    assert snapshot.items == []
    assert manager.read_channel_context(SESSION, "channel-request") is None


def test_reorder_requires_the_current_revision_and_exact_id_set(
    store: SessionMessageQueueStore,
) -> None:
    store.enqueue(SESSION, "B")
    store.enqueue(SESSION, "C")
    snapshot = store.enqueue(SESSION, "D")
    ids = [item.id for item in snapshot.items]

    reordered = store.reorder(
        SESSION, expected_revision=snapshot.revision, ordered_ids=list(reversed(ids))
    )
    assert [item.content for item in reordered.items] == ["D", "C", "B"]

    with pytest.raises(QueueConflict):
        store.reorder(
            SESSION,
            expected_revision=snapshot.revision,
            ordered_ids=list(reversed(ids)),
        )
    with pytest.raises(QueueConflict):
        store.reorder(
            SESSION,
            expected_revision=reordered.revision,
            ordered_ids=[ids[0]],
        )

    # 失败的提交不做部分应用：顺序仍是上一次成功的结果。
    assert [item.content for item in store.snapshot(SESSION).items] == ["D", "C", "B"]


def test_claim_takes_the_head_once_and_skips_claimed_items(
    store: SessionMessageQueueStore,
) -> None:
    store.enqueue(SESSION, "B")
    store.enqueue(SESSION, "C")

    first = store.claim_next(SESSION)
    second = store.claim_next(SESSION)
    third = store.claim_next(SESSION)

    assert first is not None and first.content == "B" and first.status == "claimed"
    assert first.execution_id
    assert second is not None and second.content == "C"
    assert third is None
    assert store.snapshot(SESSION).items == []

    # 领取是持久化的：同一实例再问一次仍然拿不到它。
    assert store.claim_next(SESSION) is None
    stored = store.item(SESSION, first.id)
    assert stored is not None and stored.status == "claimed"


def test_cancelled_item_is_never_claimed(store: SessionMessageQueueStore) -> None:
    snapshot = store.enqueue(SESSION, "B")
    snapshot = store.enqueue(SESSION, "C")
    cancelled_id = snapshot.items[0].id

    store.cancel(SESSION, cancelled_id)
    claimed = store.claim_next(SESSION)

    assert claimed is not None and claimed.id == snapshot.items[1].id
    assert store.claim_next(SESSION) is None


def test_consume_supplements_only_takes_delivering_items(
    store: SessionMessageQueueStore,
) -> None:
    store.enqueue(SESSION, "普通排队")
    store.enqueue_supplement(SESSION, "内部通知")

    register_active_chat_run(SESSION, "run_A")
    try:
        # 普通等待消息不会被运行中的接收点拿走。
        assert store.consume_supplements(SESSION, "run_A") == ["内部通知"]
        assert _contents(store.snapshot(SESSION)) == [("普通排队", "pending")]
        # 已消费的不会再被消费一次。
        assert store.consume_supplements(SESSION, "run_A") == []

        pending = store.snapshot(SESSION).items[0]
        store.deliver(
            SESSION, pending.id, expected_version=pending.version, target_run_id="run_A"
        )
        assert _contents(store.snapshot(SESSION)) == [("普通排队", "delivering")]
        assert store.consume_supplements(SESSION, "run_A") == ["普通排队"]
        assert store.snapshot(SESSION).items == []
    finally:
        clear_active_chat_run(SESSION, "run_A")


def test_delivery_targeted_at_another_run_is_not_consumed(
    store: SessionMessageQueueStore,
) -> None:
    snapshot = store.enqueue(SESSION, "交给 A")
    item = snapshot.items[0]
    store.deliver(
        SESSION, item.id, expected_version=item.version, target_run_id="run_A"
    )

    # 后一轮不能消费投递给上一轮的补充。
    assert store.consume_supplements(SESSION, "run_B") == []
    assert _contents(store.snapshot(SESSION)) == [("交给 A", "delivering")]

    # 目标运行结束仍未接收：退回等待，正文不丢。
    released = store.release_deliveries(SESSION, "run_A")
    assert _contents(released) == [("交给 A", "pending")]


class _Starter:
    """记录调度请求，并返回预设结果（``None`` = 会话已被占用，没有启动）。"""

    def __init__(
        self,
        result: dict[str, object] | None = ...,
    ) -> None:
        self.calls: list[tuple[str | None, dict[str, object]]] = []
        self.result = {"status": "accepted"} if result is ... else result

    async def __call__(self, sid, data, *, queued_item=None):  # noqa: ANN001, ANN204
        self.calls.append((sid, dict(data)))
        return self.result


@pytest.mark.asyncio
async def test_dispatch_starts_the_head_without_a_client_connection(
    service: SessionMessageQueueService, store: SessionMessageQueueStore
) -> None:
    starter = _Starter()
    service.set_run_starter(starter)
    await service.enqueue(SESSION, "B", dispatch=False)
    await service.enqueue(SESSION, "C", dispatch=False)

    started = await service.dispatch_next(SESSION)

    assert started is not None and started.content == "B"
    assert starter.calls == [
        (
            None,
            {"session_id": SESSION, "message": "B"},
        )
    ]
    assert _contents(store.snapshot(SESSION)) == [("C", "pending")]


@pytest.mark.asyncio
async def test_dispatch_is_blocked_while_paused_or_running(
    service: SessionMessageQueueService, store: SessionMessageQueueStore
) -> None:
    starter = _Starter()
    service.set_run_starter(starter)
    # 入队本身会触发一次调度尝试；这里只验调度决策，所以关掉它。
    await service.enqueue(SESSION, "B", dispatch=False)

    await service.pause(SESSION, reason=PAUSE_REASON_USER_STOP)
    assert await service.dispatch_next(SESSION) is None
    assert starter.calls == []

    await service.resume(SESSION)
    assert await wait_until(lambda: bool(starter.calls))
    assert [call[1]["message"] for call in starter.calls] == ["B"]


@pytest.mark.asyncio
async def test_enqueue_triggers_a_dispatch_attempt(
    service: SessionMessageQueueService, store: SessionMessageQueueStore
) -> None:
    """空闲时入队必须自己把消息跑起来，否则"正好撞上本轮结束"的消息会一直搁置。"""
    starter = _Starter()
    service.set_run_starter(starter)

    await service.enqueue(SESSION, "B")

    assert await wait_until(lambda: bool(starter.calls))
    assert [call[1]["message"] for call in starter.calls] == ["B"]
    assert store.snapshot(SESSION).items == []


@pytest.mark.asyncio
async def test_dispatch_reverts_the_claim_when_the_run_fails_to_start(
    service: SessionMessageQueueService, store: SessionMessageQueueStore
) -> None:
    starter = _Starter({"status": "error", "message": "模型服务不可用"})
    service.set_run_starter(starter)
    await service.enqueue(SESSION, "B", dispatch=False)
    await service.enqueue(SESSION, "C", dispatch=False)

    assert await service.dispatch_next(SESSION) is None

    snapshot = store.snapshot(SESSION)
    assert _contents(snapshot) == [("B", "pending"), ("C", "pending")]
    assert snapshot.paused is True
    assert snapshot.items[0].error == "模型服务不可用"


@pytest.mark.asyncio
async def test_dispatch_reverts_without_pausing_when_the_session_is_busy(
    service: SessionMessageQueueService, store: SessionMessageQueueStore
) -> None:
    # chat:send 在会话已被占用时返回 None：并发争用不是失败，不该暂停用户的队列。
    starter = _Starter(None)
    service.set_run_starter(starter)
    await service.enqueue(SESSION, "B", dispatch=False)

    assert await service.dispatch_next(SESSION) is None
    snapshot = store.snapshot(SESSION)
    assert _contents(snapshot) == [("B", "pending")]
    assert snapshot.paused is False


@pytest.mark.asyncio
async def test_run_finished_continues_only_after_normal_completion(
    service: SessionMessageQueueService, store: SessionMessageQueueStore
) -> None:
    starter = _Starter()
    service.set_run_starter(starter)
    await service.enqueue(SESSION, "B", dispatch=False)

    await service.on_run_finished(SESSION, run_id="run_A", status="paused")
    await asyncio.sleep(0)
    assert starter.calls == []  # 等待用户回答不是正常完成

    await service.on_run_finished(SESSION, run_id="run_A", status="completed")
    await wait_until(lambda: bool(starter.calls))
    assert [call[1]["message"] for call in starter.calls] == ["B"]


@pytest.mark.asyncio
async def test_run_without_terminal_status_pauses_instead_of_guessing(
    service: SessionMessageQueueService, store: SessionMessageQueueStore
) -> None:
    """这一轮没留下终态时既不接续也不丢弃：暂停等用户确认。"""
    starter = _Starter()
    service.set_run_starter(starter)
    await service.enqueue(SESSION, "B", dispatch=False)

    await service.on_run_finished(SESSION, run_id="run_A", status=None)
    await asyncio.sleep(0)

    snapshot = store.snapshot(SESSION)
    assert _contents(snapshot) == [("B", "pending")]
    assert snapshot.paused is True
    assert snapshot.pause_reason == PAUSE_REASON_RUN_UNKNOWN
    assert starter.calls == []


@pytest.mark.asyncio
async def test_interrupted_run_pauses_the_queue_and_keeps_the_rest(
    service: SessionMessageQueueService, store: SessionMessageQueueStore
) -> None:
    starter = _Starter()
    service.set_run_starter(starter)
    await service.enqueue(SESSION, "B", dispatch=False)
    await service.enqueue(SESSION, "C", dispatch=False)

    await service.on_run_finished(SESSION, run_id="run_A", status="interrupted")
    await asyncio.sleep(0)

    snapshot = store.snapshot(SESSION)
    assert _contents(snapshot) == [("B", "pending"), ("C", "pending")]
    assert snapshot.paused is True
    assert snapshot.pause_reason == PAUSE_REASON_USER_STOP
    assert starter.calls == []


@pytest.mark.asyncio
async def test_pause_only_applies_when_something_is_waiting(
    service: SessionMessageQueueService, store: SessionMessageQueueStore
) -> None:
    await service.pause_if_active(SESSION, reason=PAUSE_REASON_USER_STOP)
    assert store.snapshot(SESSION).paused is False

    await service.enqueue(SESSION, "B", dispatch=False)
    await service.pause_if_active(SESSION, reason=PAUSE_REASON_USER_STOP)
    assert store.snapshot(SESSION).paused is True


@pytest.mark.asyncio
async def test_restart_recovery_pauses_and_reverts_unconfirmed_deliveries(
    service: SessionMessageQueueService, store: SessionMessageQueueStore
) -> None:
    snapshot = await service.enqueue(SESSION, "B", dispatch=False)
    item = snapshot.items[0]
    await service.enqueue(SESSION, "C", dispatch=False)
    store.deliver(
        SESSION, item.id, expected_version=item.version, target_run_id="run_A"
    )
    claimed = store.claim_next(SESSION)  # 进程重启前刚被领取的那一条
    assert claimed is not None

    recovered = await service.recover_after_restart(service_url=None)

    assert recovered == 1
    snapshot = store.snapshot(SESSION)
    # 投递中与已领取的条目都退回等待：重启后它们的运行已经不存在了，
    # 不退回就会永远不执行，也不会出现在用户能看到的队列里。
    assert _contents(snapshot) == [("B", "pending"), ("C", "pending")]
    assert snapshot.paused is True
    assert snapshot.pause_reason == PAUSE_REASON_SERVER_RESTART


@pytest.mark.asyncio
async def test_finished_claims_are_not_resurrected_after_restart(service, store) -> None:
    store.enqueue(SESSION, "已经执行的任务")
    item = store.claim_next(SESSION)
    assert item is not None
    store.finish_claim(SESSION, item.id)
    assert await service.recover_after_restart(service_url=None) == 0
    assert store.snapshot(SESSION).items == []


@pytest.mark.asyncio
async def test_concurrent_dispatch_waits_for_first_start(service, store) -> None:
    store.enqueue(SESSION, "B")
    store.enqueue(SESSION, "C")
    entered = asyncio.Event()
    release = asyncio.Event()
    calls = []

    async def starter(_sid, payload, *, queued_item=None):
        calls.append(payload["message"])
        entered.set()
        await release.wait()
        return {"status": "accepted"}

    service.set_run_starter(starter)
    first = asyncio.create_task(service.dispatch_next(SESSION))
    try:
        await asyncio.wait_for(entered.wait(), 1)
        assert await service.dispatch_next(SESSION) is None
        assert calls == ["B"]
        assert _contents(store.snapshot(SESSION)) == [("C", "pending")]
    finally:
        release.set()
        await first


@pytest.mark.asyncio
async def test_stop_during_claim_broadcast_prevents_start(service, store) -> None:
    store.enqueue(SESSION, "B")
    starter = _Starter()
    service.set_run_starter(starter)

    async def stop_after_claim(snapshot):
        if not snapshot.items:
            await service.pause_if_active(SESSION, reason=PAUSE_REASON_USER_STOP)

    # Stop is injected at the first yield after the durable claim.
    async def broadcast(snapshot):
        service.set_broadcaster(None)
        await stop_after_claim(snapshot)

    service.set_broadcaster(broadcast)
    assert await service.dispatch_next(SESSION) is None
    assert starter.calls == []
    assert _contents(store.snapshot(SESSION)) == [("B", "pending")]
    assert store.snapshot(SESSION).paused


def test_claim_respects_durable_pause(store) -> None:
    store.enqueue(SESSION, "B")
    store.set_paused(SESSION, paused=True, reason=PAUSE_REASON_USER_STOP)
    assert store.claim_next(SESSION) is None


def test_unconsumed_internal_supplement_returns_to_queue(store) -> None:
    store.enqueue_supplement(SESSION, "内部通知")
    snapshot = store.release_deliveries(SESSION, "run_A")
    assert _contents(snapshot) == [("内部通知", "pending")]


@pytest.mark.asyncio
async def test_broadcast_carries_the_authoritative_snapshot(
    service: SessionMessageQueueService, store: SessionMessageQueueStore
) -> None:
    snapshots = []

    async def collect(snapshot) -> None:  # noqa: ANN001
        snapshots.append(snapshot)

    service.set_broadcaster(collect)
    await service.enqueue(SESSION, "B")
    await service.pause(SESSION, reason=PAUSE_REASON_USER_STOP)

    assert [snap.revision for snap in snapshots] == sorted(
        snap.revision for snap in snapshots
    )
    assert snapshots[-1].paused is True
    assert _contents(snapshots[-1]) == [("B", "pending")]


@pytest.mark.asyncio
async def test_delete_session_queue_removes_messages_and_pause(
    service: SessionMessageQueueService, store: SessionMessageQueueStore
) -> None:
    await service.enqueue(SESSION, "B")
    await service.pause(SESSION, reason=PAUSE_REASON_USER_STOP)

    await service.delete_session_queue(SESSION)

    snapshot = store.snapshot(SESSION)
    assert snapshot.items == []
    assert snapshot.paused is False
    assert store.claim_next(SESSION) is None


@pytest.mark.asyncio
async def test_runner_receives_only_selected_supplement_with_durable_command_id(service, store):
    await service.enqueue(SESSION, "普通排队", dispatch=False)
    selected = await service.enqueue(SESSION, "补充", dispatch=False)
    item = selected.items[-1]
    sent = []

    async def run_id(sid):
        return "run_A"

    async def send(sid, rid, command_id, text):
        sent.append((sid, rid, command_id, text))

    service.set_runner_delivery(run_id, send)
    await service.deliver(SESSION, item.id, expected_version=item.version)
    assert sent == [(SESSION, "run_A", item.id, "补充")]
    assert _contents(store.snapshot(SESSION)) == [("普通排队", "pending"), ("补充", "delivering")]
    assert store.item(SESSION, item.id).target_run_id == "run_A"
    # Redis acceptance never marks the message consumed; only log receipt does.
    assert store.item(SESSION, item.id).status == "delivering"


@pytest.mark.asyncio
async def test_restart_preserves_delivery_to_a_surviving_runner(service, store):
    snapshot = await service.enqueue(SESSION, "补充", dispatch=False)
    item = snapshot.items[0]
    store.deliver(SESSION, item.id, expected_version=item.version, target_run_id="run_A")

    async def active(sid):
        return True

    service.set_run_active_resolver(active)
    await service.recover_after_restart(service_url=None)
    assert store.item(SESSION, item.id).status == "delivering"
    assert not store.snapshot(SESSION).paused


@pytest.mark.asyncio
async def test_terminal_reconciles_runner_receipt_before_releasing_delivery(service, store):
    snapshot = await service.enqueue(SESSION, "补充", dispatch=False)
    item = snapshot.items[0]
    store.deliver(SESSION, item.id, expected_version=item.version, target_run_id="run_A")
    calls = []

    async def run_id(sid):
        return "run_A"

    async def send(*args):
        raise AssertionError("already delivered")

    async def reconcile(sid):
        calls.append("receipt")
        assert store.item(sid, item.id).status == "delivering"
        store.consume_supplements(sid, "run_A")

    service.set_runner_delivery(run_id, send, reconcile)
    await service.on_run_finished(SESSION, run_id="run_A", status="completed")
    assert calls == ["receipt"]
    assert store.item(SESSION, item.id).status == "consumed"
    assert store.snapshot(SESSION).items == []


def test_prepared_request_is_atomic_immutable_and_survives_restart(store):
    options = {"mode": "executing", "model": "chosen-model", "thinking_override": False, "context_attachments": [{"id": "receipt", "label": "报告", "content": "完整结果"}]}
    snapshot = store.enqueue(SESSION, "hello", client_request_id="prepared-1", prepared_options=options)
    receipt = store.prepared_request(SESSION, "prepared-1")
    assert receipt["status"] == "accepted"
    assert receipt["item_id"] == snapshot.items[0].id
    restarted = SessionMessageQueueStore(store._db_path)
    assert restarted.enqueue(SESSION, "hello", client_request_id="prepared-1", prepared_options=options).revision == snapshot.revision
    for text, changed in [("different", options), ("hello", {**options, "context_attachments": [{"id": "receipt", "label": "报告", "content": "改写"}]}), ("hello", {"model": "different"}), ("hello", None)]:
        with pytest.raises(QueueConflict):
            restarted.enqueue(SESSION, text, client_request_id="prepared-1", prepared_options=changed)
    assert restarted.prepared_request("other-session", "prepared-1")["status"] == "not_found"
    with pytest.raises(QueueConflict):
        store.update_content(SESSION, snapshot.items[0].id, expected_version=1, content="changed")
    item = store.claim_next(SESSION)
    store.finish_claim(SESSION, item.id)
    assert restarted.prepared_request(SESSION, "prepared-1")["queue_status"] == "consumed"
    assert restarted.enqueue(SESSION, "hello", client_request_id="prepared-1", prepared_options=options).items == []


@pytest.mark.asyncio
async def test_prepared_dispatch_preserves_parameters_and_does_not_block_loop(service, store):
    import threading
    entered = threading.Event()
    release = threading.Event()
    original = store.enqueue

    def blocked(*args, **kwargs):
        entered.set()
        assert release.wait(2)
        return original(*args, **kwargs)

    store.enqueue = blocked
    task = asyncio.create_task(service.enqueue(SESSION, "hello", client_request_id="prepared-1", prepared_options={"mode": "executing", "model": "selected", "context_attachments": [{"id": "r", "label": "报告", "content": "结果"}]}, dispatch=False))
    try:
        assert await asyncio.to_thread(entered.wait, 1)
        # The database thread is held; an unrelated coroutine still runs.
        await asyncio.sleep(0)
    finally:
        release.set()
    await task
    starter = _Starter()
    service.set_run_starter(starter)
    await service.dispatch_next(SESSION)
    assert starter.calls[0][1]["model"] == "selected"
    assert starter.calls[0][1]["mode"] == "executing"
    assert starter.calls[0][1]["client_request_id"] == "prepared-1"
    assert starter.calls[0][1]["context_attachments"][0]["content"] == "结果"


def test_prepared_concurrent_retries_create_one_item(store):
    from concurrent.futures import ThreadPoolExecutor

    def submit(_):
        return SessionMessageQueueStore(store._db_path).enqueue(SESSION, "hello", client_request_id="shared-request", prepared_options={})

    with ThreadPoolExecutor(max_workers=4) as pool:
        receipts = list(pool.map(submit, range(8)))
    assert len({snapshot.items[0].id for snapshot in receipts}) == 1
    assert len(store.snapshot(SESSION).items) == 1


@pytest.mark.asyncio
async def test_prepared_attachments_cannot_be_lost_through_supplement(service, store):
    service.set_run_active_resolver(lambda _: True)
    snapshot = await service.enqueue(SESSION, "任务已完成", client_request_id="receipt",
        prepared_options={"context_attachments": [{"id": "r", "label": "报告", "content": "结果"}]}, dispatch=False)
    item = snapshot.items[0]
    with pytest.raises(QueueConflict, match="资料"):
        await service.deliver(SESSION, item.id, expected_version=item.version)
    assert store.item(SESSION, item.id).status == "pending"
