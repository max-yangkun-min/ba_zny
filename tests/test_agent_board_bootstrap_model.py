"""Agent Board must share the Engine's new-session model resolver."""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest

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
