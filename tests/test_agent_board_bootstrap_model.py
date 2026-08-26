"""Agent Board must share the Engine's new-session model resolver."""

from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace

import pytest

from blade_agent.core.events import Event
from blade_agent.host.agent_board.models import AgentBoardProject
from blade_agent.server.routes import _agent_board_bootstrap as bootstrap


def test_bootstrap_uses_engine_default_model_resolver(monkeypatch) -> None:
    engine = SimpleNamespace(resolve_default_model=lambda user_id: f"resolved/{user_id}")
    monkeypatch.setattr(bootstrap, "get_engine", lambda: engine)

    assert bootstrap.resolve_bootstrap_model("u1") == "resolved/u1"


@pytest.mark.asyncio
async def test_bootstrap_binds_runtime_before_async_failure_cleanup(monkeypatch) -> None:
    deleted: list[str] = []
    bound: list[str] = []

    class FakeEngine:
        @staticmethod
        def create_session(**kwargs: object) -> str:
            hook = kwargs["pre_workspace_hook"]
            assert callable(hook)
            hook("bootstrap-session", Path("/unused"))
            return "bootstrap-session"

        @staticmethod
        def delete_session(_session_id: str) -> bool:
            raise AssertionError("async bootstrap must not call sync cleanup")

        @staticmethod
        async def delete_session_async(session_id: str) -> bool:
            deleted.append(session_id)
            return True

    def bind_runtime(session_id: str) -> None:
        bound.append(session_id)

    class FakeStore:
        @staticmethod
        def add_session(**_kwargs: object) -> None:
            raise RuntimeError("store failed")

    project = AgentBoardProject(
        id=7,
        user_id="u1",
        name="Portal",
        description="",
        workspace_path="/root/projects/portal",
        create_mode="local",
        status="pending",
        created_at="2026-07-23T00:00:00+00:00",
        updated_at="2026-07-23T00:00:00+00:00",
    )
    monkeypatch.setattr(bootstrap, "get_engine", lambda: FakeEngine())
    monkeypatch.setattr(
        bootstrap,
        "get_agent_board_store",
        lambda: FakeStore(),
    )

    with pytest.raises(RuntimeError, match="store failed"):
        await bootstrap.start_project_bootstrap(
            project,
            "u1",
            solution_id="app-dev",
            biz_role_id="default",
            pre_init_hook=lambda _sid, _path: None,
            resolve_dir_path=lambda _path, root: root,
            get_user_home=lambda _user_id: Path("/root"),
            bind_runtime=bind_runtime,
        )

    assert bound == ["bootstrap-session"]
    assert deleted == ["bootstrap-session"]


@pytest.mark.asyncio
async def test_bootstrap_emits_interrupted_when_cancelled_before_chat_starts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A stop during engine.chat prestart must not leave the UI streaming forever."""

    background_sessions: dict[str, asyncio.Task[None]] = {}
    events: list[Event] = []
    status_updates: list[tuple[str, object]] = []

    class FakeBridge:
        chat_ended = False

        def on_event(self, event: Event) -> None:
            events.append(event)
            self.chat_ended = event.type == "chat:end"

    class FakeEngine:
        session_manager = SimpleNamespace(
            clear_standalone_workspace_path=lambda _session_id: None,
            index=SimpleNamespace(
                update_status=lambda session_id, status: status_updates.append(
                    (session_id, status)
                )
            ),
        )

        @staticmethod
        def create_session(**_kwargs: object) -> str:
            return "bootstrap-session"

        @staticmethod
        async def chat(*_args: object, **_kwargs: object) -> None:
            # Model/history/prompt preparation in the real engine can be
            # cancelled before it reaches its inner cancellation handler.
            await asyncio.Event().wait()

        @staticmethod
        async def delete_session_async(_session_id: str) -> bool:
            return True

    class FakeStore:
        @staticmethod
        def add_session(**_kwargs: object) -> None:
            return None

    bridge = FakeBridge()
    monkeypatch.setattr(bootstrap, "get_engine", lambda: FakeEngine())
    monkeypatch.setattr(bootstrap, "get_agent_board_store", lambda: FakeStore())
    monkeypatch.setattr(bootstrap, "get_background_sessions", lambda: background_sessions)
    monkeypatch.setattr(bootstrap, "get_socketio_server", lambda: SimpleNamespace())
    monkeypatch.setattr(bootstrap, "broadcast_session_created", _async_noop)
    monkeypatch.setattr(bootstrap, "create_socket_bridge", lambda *_args: bridge)
    monkeypatch.setattr(bootstrap, "build_project_initial_message", lambda *_args, **_kwargs: "start")

    project = AgentBoardProject(
        id=7,
        user_id="u1",
        name="Portal",
        description="",
        workspace_path="/root/projects/portal",
        create_mode="local",
        status="pending",
        created_at="2026-07-23T00:00:00+00:00",
        updated_at="2026-07-23T00:00:00+00:00",
    )

    await bootstrap.start_project_bootstrap(
        project,
        "u1",
        solution_id="app-dev",
        biz_role_id="default",
        pre_init_hook=lambda _sid, _path: None,
        resolve_dir_path=lambda _path, root: root,
        get_user_home=lambda _user_id: Path("/root"),
    )
    task = background_sessions["bootstrap-session"]
    await asyncio.sleep(0)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert [(event.type, event.payload) for event in events] == [
        ("chat:end", {"status": "interrupted"})
    ]
    assert status_updates == [
        ("bootstrap-session", bootstrap.SessionStatus.INTERRUPTED)
    ]
    assert background_sessions == {}


async def _async_noop(*_args: object, **_kwargs: object) -> None:
    return None
