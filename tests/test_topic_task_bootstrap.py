from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from blade_agent.core.events import Event
from blade_agent.host.runner_port import RunDeliveryError, RunObservationError, RunRejectedError, RunTicket
from blade_agent.host.sessions.chat_groups import ChatGroupStore
from blade_agent.host.sessions.index import SessionIndex
from blade_agent.host.sessions.topic_tasks import TopicTaskStore
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.routes import _topic_task_bootstrap as bootstrap


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", [None, "create", "submit", "rejected", "delivery", "observation"])
async def test_bootstrap_admission_owner_message_and_cleanup(
    tmp_path, monkeypatch, failure
):
    groups, index, tasks = (
        ChatGroupStore(tmp_path),
        SessionIndex(tmp_path),
        TopicTaskStore(tmp_path),
    )
    group = groups.create("a", "Topic", "Private instruction must not enter message")
    groups.add_members(group.id, "a", ["b"], "viewer")
    task = tasks.create(
        group.id,
        "a",
        title="Read report",
        description="Summarize findings",
        owner_user_id="b",
        start_agent=True,
    )
    auth = AuthenticatedUser(user_id="a", username="a", avatar_url=None)
    calls, background = [], {}
    finished = asyncio.Event()

    def create(*, user_id, chat_group_id, memory_enabled, pre_init_hook):
        assert chat_group_id == group.id
        assert user_id == "a"
        assert memory_enabled is False
        if failure == "create":
            raise ValueError("create failed")
        index.create("private-session", "", user_id=user_id, chat_group_id=chat_group_id)
        pre_init_hook("private-session", Path(tmp_path))
        return "private-session"

    async def chat(sid, message, **kwargs):
        calls.append((sid, message, kwargs["display_message"]))
        if failure == "submit":
            raise ValueError("submit failed")
        if failure == "rejected":
            raise RunRejectedError(RunTicket(sid, "declined-run"))
        if failure in {"delivery", "observation"}:
            error_type = RunDeliveryError if failure == "delivery" else RunObservationError
            raise error_type(RunTicket(sid, "accepted-run"), OSError("transport failed"))
        assert tasks.get(group.id, task["id"], "a")["session_id"] == sid
        kwargs["event_handler"].on_event(Event(type="chat:start", session_id=sid))

    async def none(*args):
        return None

    async def release(*args):
        finished.set()

    async def delete(sid):
        index.delete(sid)

    engine = SimpleNamespace(
        chat=chat,
        create_session=create,
        _chat_group_store=groups,
        _workspace=tmp_path,
        resources=object(),
        delete_session_async=delete,
        take_pending_session_title=lambda _: None,
        take_pending_memory_extraction=lambda _: None,
        finalize_pending_session_title=none,
        finalize_pending_memory_extraction=none,
        release_session_runtime_after_chat=release,
        session_manager=SimpleNamespace(index=index),
    )
    monkeypatch.setattr(bootstrap, "get_engine", lambda: engine)
    monkeypatch.setattr(bootstrap, "get_background_sessions", lambda: background)
    monkeypatch.setattr(bootstrap, "get_user_db", lambda: SimpleNamespace(get_preference=lambda *_: "false"))
    activate, broadcast = AsyncMock(), AsyncMock()
    monkeypatch.setattr(bootstrap, "enable_default_plugins", activate)
    monkeypatch.setattr(bootstrap, "broadcast_user_session_created", broadcast)
    monkeypatch.setattr(bootstrap, "_registry_token", AsyncMock(return_value=None))
    if failure in {"delivery", "observation"}:
        error_type = RunDeliveryError if failure == "delivery" else RunObservationError
        with pytest.raises(error_type, match="暂时无法确认运行进度"):
            await bootstrap.start_topic_task(task, auth, tasks)
        assert index.get("private-session") is not None
        assert tasks.get(group.id, task["id"], "a")["session_id"] == "private-session"
        assert not finished.is_set()
    elif failure == "rejected":
        with pytest.raises(RunRejectedError) as rejected:
            await bootstrap.start_topic_task(task, auth, tasks)
        assert rejected.value.status_code == 409
        assert index.get("private-session") is None
    elif failure:
        with pytest.raises(ValueError, match="failed"):
            await bootstrap.start_topic_task(task, auth, tasks)
        assert index.get("private-session") is None
    else:
        assert await bootstrap.start_topic_task(task, auth, tasks) == "private-session"
        await asyncio.wait_for(finished.wait(), 1)
        assert index.get("private-session").user_id == "a"
        assert index.get("private-session").initiator == "ui"
        activate.assert_awaited_once()
        broadcast.assert_awaited_once_with("a", "private-session")
        assert calls == [
            (
                "private-session",
                "任务 #1：Read report\n\nSummarize findings",
                "任务 #1：Read report\n\nSummarize findings",
            )
        ]
        other = tasks.get(group.id, task["id"], "b")
        assert other["session_id"] is None and other["agent_started"]
        assert tasks.get(group.id, task["id"], "a")["status"] == "doing"
    assert background == {}


@pytest.mark.asyncio
async def test_disconnected_request_does_not_cancel_task_creation(monkeypatch):
    from blade_agent.server.routes import topic_tasks

    started, finish = asyncio.Event(), asyncio.Event()
    completed = []

    async def create(*args):
        started.set()
        await finish.wait()
        completed.append(True)
        return {"id": "task"}

    monkeypatch.setattr(topic_tasks, "_create_topic_task", create)
    request = asyncio.create_task(
        topic_tasks.create_topic_task(
            "g",
            topic_tasks.TopicTaskCreate(title="Work", owner_user_id="a"),
            AuthenticatedUser(user_id="a", username="a", avatar_url=None),
        )
    )
    await asyncio.wait_for(started.wait(), 1)
    request.cancel()
    with pytest.raises(asyncio.CancelledError):
        await request
    finish.set()
    await asyncio.wait_for(finish.wait(), 1)
    await asyncio.sleep(0)
    assert completed == [True]


@pytest.mark.asyncio
async def test_task_database_and_name_reads_are_off_event_loop(monkeypatch):
    import threading
    from blade_agent.server.routes import topic_tasks

    loop_thread = threading.get_ident()
    calls = []

    def record(name, result):
        assert threading.get_ident() != loop_thread, f"{name} blocked event loop"
        calls.append(name)
        return result

    task = {"id": "task", "group_id": "g"}
    store = SimpleNamespace(
        create=lambda *args, **kwargs: record("create", task),
        get=lambda *args, **kwargs: record("get", task),
    )
    monkeypatch.setattr(topic_tasks, "_store", lambda: store)
    monkeypatch.setattr(topic_tasks, "_task_names", lambda rows: record("names", rows))
    result = await topic_tasks.create_topic_task(
        "g",
        topic_tasks.TopicTaskCreate(title="Work", owner_user_id="a"),
        AuthenticatedUser(user_id="a", username="a", avatar_url=None),
    )
    assert result == task
    assert calls == ["create", "get", "names"]
