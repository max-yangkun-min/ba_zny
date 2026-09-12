from concurrent.futures import ThreadPoolExecutor

import pytest

from blade_agent.host.sessions.index import SessionIndex
from blade_agent.host.sessions.runtime_index import RuntimeLifecycleError, SessionRuntimeIndex
from blade_agent.host.sessions.runtime_lifecycle import RuntimeLifecycle


def setup(tmp_path):
    sessions = SessionIndex(tmp_path)
    sessions.create("first", "first session")
    sessions.create("second", "second session")
    runtime = SessionRuntimeIndex(tmp_path)
    runtime.bind("first", "daemon", daemon_id="desktop")
    runtime.bind("second", "daemon", daemon_id="desktop")
    return sessions, runtime


def test_two_workers_share_one_closing_epoch_and_hide_it_from_runtime_queries(tmp_path):
    _, first = setup(tmp_path)
    second = SessionRuntimeIndex(tmp_path)
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda index: index.begin_close("first"), (first, second)))
    assert [item.runtime_generation for item in results] == [2, 2]
    with pytest.raises(RuntimeLifecycleError, match="关闭"):
        first.get("first")
    assert [item.session_id for item in second.list_by_session_ids(["first", "second"])] == ["second"]
    assert second.get("second").runtime_generation == 1


def test_closing_daemon_session_never_falls_back_to_sandbox_features(monkeypatch):
    """Browser and app mirror must retain daemon identity while closing.

    The sandbox port proxy used to be checked here too; it is served by the Go
    gateway now, and the same property is pinned by
    ``TestPortProxyOwnership`` in ba/internal/server/session_port_proxy_test.go.
    """
    from blade_agent.server.routes import session_app_mirror, session_browser

    index = type(
        "Index",
        (),
        {
            "get_including_closed": lambda _self, _session_id: type(
                "Binding", (), {"runtime_type": "daemon", "runtime_state": "closing"}
            )(),
        },
    )()
    for module in (session_browser, session_app_mirror):
        monkeypatch.setattr(module, "get_session_runtime_index", lambda: index)
        assert module._is_daemon_session("closing-session")


def test_old_delete_and_cleanup_cannot_remove_a_restored_session(tmp_path):
    sessions, runtime = setup(tmp_path)
    closing = runtime.begin_close("first")
    restored = runtime.restore_active("first", closing.runtime_generation)
    assert restored.runtime_generation == 3
    with pytest.raises(ValueError, match="代次"):
        sessions.delete("first", runtime_generation=closing.runtime_generation)
    assert sessions.get("first") is not None
    assert not runtime.finish_cleanup("first", closing.runtime_generation)
    assert runtime.get("first").runtime_generation == 3


def test_committed_delete_cannot_reopen_and_retains_retryable_cleanup(tmp_path):
    sessions, runtime = setup(tmp_path)
    closing = runtime.begin_close("first")
    assert sessions.delete("first", runtime_generation=closing.runtime_generation)
    assert sessions.get("first") is None
    assert runtime.restore_active("first", closing.runtime_generation) is None
    assert runtime.get("first") is None
    pending = runtime.pending_cleanup()
    assert [(item.session_id, item.runtime_generation, item.runtime_state) for item in pending] == [("first", 2, "deleted")]
    assert not runtime.finish_cleanup("first", 1)
    assert runtime.finish_cleanup("first", 2)
    assert runtime.pending_cleanup() == []


@pytest.mark.asyncio
async def test_lost_close_ack_restores_only_in_a_new_epoch(tmp_path):
    sessions, runtime = setup(tmp_path)
    calls = []

    async def fence(binding, action):
        calls.append((action, binding.runtime_generation))
        if action == "close":
            raise TimeoutError("ack lost")

    with pytest.raises(TimeoutError):
        await RuntimeLifecycle(runtime, fence).close("first")
    assert calls == [("close", 2), ("open", 3)]
    assert sessions.get("first") is not None
    assert runtime.get("first").runtime_generation == 3


@pytest.mark.asyncio
async def test_restore_invalidates_native_approval_after_winning_new_epoch(tmp_path):
    _, runtime = setup(tmp_path)
    invalidated = []

    async def fence(_binding, action):
        if action == "close":
            raise TimeoutError("ack lost")

    async def after_restore(binding):
        invalidated.append((binding.session_id, binding.runtime_generation))

    with pytest.raises(TimeoutError):
        await RuntimeLifecycle(runtime, fence, after_restore=after_restore).close("first")
    assert invalidated == [("first", 2)]
    assert runtime.get("first").runtime_generation == 3


@pytest.mark.asyncio
async def test_superseded_restore_does_not_invalidate_newer_native_turn(tmp_path):
    _, runtime = setup(tmp_path)
    closing = runtime.begin_close("first")
    assert runtime.restore_active("first", closing.runtime_generation) is not None
    invalidated = []

    async def fence(_binding, _action):
        return None

    async def after_restore(binding):
        invalidated.append(binding.runtime_generation)

    assert not await RuntimeLifecycle(runtime, fence, after_restore=after_restore).restore(closing)
    assert invalidated == []


def test_repeated_deleted_generation_is_an_idempotent_session_delete(tmp_path):
    sessions, runtime = setup(tmp_path)
    closing = runtime.begin_close("first")
    assert sessions.delete("first", runtime_generation=closing.runtime_generation)
    assert sessions.delete("first", runtime_generation=closing.runtime_generation)


@pytest.mark.asyncio
async def test_another_worker_committed_delete_is_never_reopened_on_error(tmp_path):
    sessions, runtime = setup(tmp_path)
    calls = []

    async def fence(binding, action):
        calls.append(action)
        sessions.delete("first", runtime_generation=binding.runtime_generation)
        raise TimeoutError("ack lost after another worker deleted")

    with pytest.raises(TimeoutError):
        await RuntimeLifecycle(runtime, fence).close("first")
    assert calls == ["close"]
    assert runtime.get_including_closed("first").runtime_state == "deleted"


@pytest.mark.asyncio
async def test_cleanup_failure_remains_retryable_without_reopening(tmp_path):
    sessions, runtime = setup(tmp_path)
    closing = runtime.begin_close("first")
    sessions.delete("first", runtime_generation=closing.runtime_generation)
    failing = True

    async def fence(binding, action):
        assert action == "cleanup" and binding.runtime_generation == 2
        if failing:
            raise TimeoutError("offline")

    lifecycle = RuntimeLifecycle(runtime, fence)
    assert not await lifecycle.cleanup(closing)
    assert len(runtime.pending_cleanup()) == 1 and runtime.get("first") is None
    failing = False
    assert await lifecycle.cleanup(closing)
    assert runtime.pending_cleanup() == []
