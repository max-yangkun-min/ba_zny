"""Agent Board must share the Engine's new-session model resolver."""

from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from blade_agent.host.agent_board.models import AgentBoardProject
from blade_agent.server.routes import _agent_board_bootstrap as bootstrap


def test_bootstrap_uses_engine_default_model_resolver(monkeypatch) -> None:
    engine = SimpleNamespace(resolve_default_model=lambda user_id: f"resolved/{user_id}")
    monkeypatch.setattr(bootstrap, "get_engine", lambda: engine)

    assert bootstrap.resolve_bootstrap_model("u1") == "resolved/u1"


@pytest.mark.asyncio
async def test_bootstrap_observer_cancel_preserves_actual_run(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Observer shutdown must not declare an unconfirmed runner interrupted."""

    background_sessions: dict[str, asyncio.Task[None]] = {}
    submitted = []
    set_enabled = Mock()
    refs = [{"provider": "skill", "id": "develop-skill", "label": "开发技能"}]
    status_updates: list[tuple[str, object]] = []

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
            set_enabled.assert_called_once_with("bootstrap-session", "mine", "u1", False)
            submitted.append(_kwargs)
            await asyncio.Event().wait()

        @staticmethod
        async def delete_session_async(_session_id: str) -> bool:
            return True

    class FakeStore:
        @staticmethod
        def add_session(**_kwargs: object) -> None:
            return None

    sio = SimpleNamespace(emit=AsyncMock())
    monkeypatch.setattr(bootstrap, "get_engine", lambda: FakeEngine())
    monkeypatch.setattr(bootstrap, "get_daemon_store", lambda: SimpleNamespace(list_instances=lambda user: [SimpleNamespace(id="mine")]))
    monkeypatch.setattr(bootstrap, "get_session_computer_store", lambda: SimpleNamespace(set_enabled=set_enabled))
    monkeypatch.setattr(bootstrap, "get_agent_board_store", lambda: FakeStore())
    monkeypatch.setattr(bootstrap, "get_background_sessions", lambda: background_sessions)
    monkeypatch.setattr(bootstrap, "get_socketio_server", lambda: sio)
    monkeypatch.setattr(bootstrap, "broadcast_session_created", _async_noop)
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
        refs=refs,
        excluded_computers=["mine", "deleted-or-foreign"],
    )
    task = background_sessions["bootstrap-session"]
    await asyncio.sleep(0)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    sio.emit.assert_not_awaited()
    assert submitted[0]["refs"] == refs
    assert status_updates == []
    assert background_sessions == {}


async def _async_noop(*_args: object, **_kwargs: object) -> None:
    return None
