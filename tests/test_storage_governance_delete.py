from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from blade_agent.host.container_paths import container_group_workspace_path, container_workspace_path
from blade_agent.server import deps, runner_maintenance
from blade_agent.server.routes import sessions


@pytest.mark.asyncio
@pytest.mark.parametrize("shared", [False, True], ids=["dedicated-workspace", "shared-workspace"])
async def test_storage_delete_reuses_owned_session_cleanup_without_deleting_shared_files(
    tmp_path, monkeypatch, shared,
):
    sid = "session"
    group = "group" if shared else None
    home = tmp_path / "home"
    keep = home / "keep.txt"
    folder = home / "workspaces" / sid
    folder.mkdir(parents=True)
    keep.write_bytes(b"shared user file")
    own = folder / "notes.txt"
    own.write_bytes(b"work file")
    (folder / "shared-link").symlink_to(keep)
    persistent = Mock(return_value=folder)
    engine = SimpleNamespace(
        get_session=Mock(return_value=SimpleNamespace(
            user_id="owner", workspace_path=container_group_workspace_path(group) if group else container_workspace_path(sid),
            chat_group_id=group, solution_id="chat",
        )),
        session_manager=SimpleNamespace(project_workspace_path=Mock(return_value=None), default_workspace_for_session=persistent),
        ensure_user_home_async=AsyncMock(),
        delete_session_async=AsyncMock(return_value=True),
    )
    monkeypatch.setattr(deps, "get_engine", lambda: engine)
    monkeypatch.setattr(sessions, "get_engine", lambda: engine)
    monkeypatch.setattr(sessions, "get_agent_board_store_optional", lambda: None)
    monkeypatch.setattr(sessions, "_close_session_browser_tabs", AsyncMock())
    monkeypatch.setattr(sessions, "get_runtime_env_store", lambda: SimpleNamespace(clear=Mock()))
    monkeypatch.setattr(sessions, "get_session_message_queue", lambda: SimpleNamespace(delete_session_queue=AsyncMock()))
    monkeypatch.setattr(deps, "get_search_index_runtime", lambda: SimpleNamespace(index=SimpleNamespace(delete_session=Mock())))

    result = await runner_maintenance.session_maintenance({
        "operation": "storage-delete", "session_id": sid, "user_id": "owner",
    })

    engine.delete_session_async.assert_awaited_once_with(sid, require_idle=True, storage_cleanup=True)
    assert result == {"deleted": True, "workspace_deleted": not shared, "workspace_bytes": 0 if shared else len(b"work file")}
    assert own.exists() is shared
    assert keep.read_bytes() == b"shared user file"
    assert persistent.call_count == int(not shared)
