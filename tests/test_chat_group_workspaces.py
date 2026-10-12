from __future__ import annotations

import asyncio
from pathlib import Path
from unittest.mock import AsyncMock

import pytest

from test_chat_groups import _auth, _make_client
from blade_agent.host.execution.workspace_lease import WorkspaceLeaseRegistry
from blade_agent.host.runner_port import RunState
from blade_agent.host.sessions import SessionStatus
from tests._helpers.history import bind_offline_history
from tests._helpers.app_runtime import offline_maintenance as offline_maintenance
from blade_agent.server.deps import get_engine, get_session_runtime_index


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


def _group(client, name="分析"):
    response = client.post("/api/chat-groups", headers=_auth(), json={"name": name})
    assert response.status_code == 200, response.text
    return response.json()


def test_group_shares_files_but_not_session_skills(tmp_path):
    client = _make_client(tmp_path)
    group = _group(client)
    engine = get_engine()
    manager = engine.session_manager
    group_dir = manager.group_workspace("u1", group["id"])
    assert group_dir.is_dir()
    assert group["workspace_path"] == f"/root/Groups/{group['id']}"
    ids = [
        engine.create_session("分析", user_id="u1", chat_group_id=group["id"])
        for _ in range(2)
    ]
    assert all(manager.sandbox_workspace_for_session(sid) == group_dir for sid in ids)
    assert all(manager.uses_group_workspace(sid) for sid in ids)
    (group_dir / "report.txt").write_text("shared")
    assert (
        manager.sandbox_workspace_for_session(ids[1]) / "report.txt"
    ).read_text() == "shared"
    manager.index.set_plugin_selected(ids[0], "data", True)
    manager.index.set_plugin_selected(ids[1], "report", True)
    assert engine.resources.selected_plugins(ids[0]) == {"data"}
    assert engine.resources.selected_plugins(ids[1]) == {"report"}
    first_skills, second_skills = [manager.sandbox_skill_root(sid) for sid in ids]
    (first_skills / "private.txt").write_text("first only")
    assert first_skills != second_skills
    assert not (second_skills / "private.txt").exists()
    client.patch(
        f"/api/chat-groups/{group['id']}", headers=_auth(), json={"name": "改名"}
    )
    assert group_dir.is_dir()


@pytest.mark.usefixtures("offline_maintenance")
def test_move_switches_directory_without_moving_files(tmp_path, monkeypatch):
    client = _make_client(tmp_path)
    a, b = _group(client, "A"), _group(client, "B")
    engine = get_engine()
    manager = engine.session_manager
    sid = engine.create_session("接力", user_id="u1", chat_group_id=a["id"])
    source = manager.sandbox_workspace_for_session(sid)
    (source / "a.txt").write_text("A")
    skills = manager.sandbox_skill_root(sid)
    history = manager.history_store(sid).all_entries()
    rebound = []
    monkeypatch.setattr(
        engine,
        "rebind_session_workspace",
        lambda sid: rebound.append(manager.workspace_display_path(sid)),
    )
    for target, expected in [
        (b["id"], b["workspace_path"]),
        (None, f"/root/智能助手工作空间/{sid}"),
    ]:
        response = client.patch(
            f"/api/sessions/{sid}", headers=_auth(), json={"chat_group_id": target}
        )
        assert response.status_code == 200, response.text
        assert response.json()["workspace_path"] == expected
        assert rebound[-1] == expected
        assert response.json()["chat_group_id"] == target
        assert not (manager.sandbox_workspace_for_session(sid) / "a.txt").exists()
        assert manager.sandbox_skill_root(sid) == skills
        assert manager.history_store(sid).all_entries() == history
        context = manager.group_workspace_context(sid)
        assert "原文件未迁移" in context
        assert expected in context
    assert (source / "a.txt").read_text() == "A"


def test_rest_create_uses_group_directory_and_rejects_daemon(tmp_path):
    client = _make_client(tmp_path)
    group = _group(client)
    response = client.post(
        "/api/sessions",
        headers=_auth(),
        json={"chat_group_id": group["id"], "runtime_type": "sandbox"},
    )
    assert response.status_code == 200, response.text
    sid = response.json()["session_id"]
    assert get_engine().get_session(sid).workspace_path == group["workspace_path"]
    response = client.post(
        "/api/sessions",
        headers=_auth(),
        json={"chat_group_id": group["id"], "runtime_type": "daemon"},
    )
    assert response.status_code == 409, response.text


@pytest.mark.asyncio
async def test_move_context_uses_standard_diff_and_deduplication(tmp_path):
    from blade_agent.host.prompting.builtin.runtime import load_group_workspace
    from blade_agent.host.prompting.context_projector import ContextProjector
    from blade_agent.host.prompting.types import (
        AssembledContext,
        ContextLoadContext,
        ContextServices,
    )
    from blade_agent.host.sessions.context import ContextBuilder
    from blade_agent.host.sessions.manager import SessionManager

    from blade_agent.host.sessions.chat_groups import ChatGroupStore

    manager = SessionManager(tmp_path)
    bind_offline_history(manager)
    groups = ChatGroupStore(tmp_path)
    a = groups.create("u1", "A")
    b = groups.create("u1", "B")
    manager.create_session("s1", "分析", user_id="u1", chat_group_id=a.id)
    store = manager.history_store("s1")
    builder = ContextBuilder(store)
    projector = ContextProjector()

    async def fetch(_ctx):
        return await asyncio.to_thread(manager.group_workspace_context, "s1")

    ctx = ContextLoadContext(
        snapshot=None,
        session_id="s1",
        user_id="u1",
        loop_name="root",
        start_reason="user",
        services=ContextServices(group_workspace=fetch),
    )

    async def project(tip):
        result = await load_group_workspace(ctx)
        return projector.project(
            session_id="s1",
            context_builder=builder,
            branch_tip=tip,
            expected=(
                AssembledContext(
                    name="chat-group-workspace",
                    order=345,
                    result=result,
                    update_format="diff",
                ),
            ),
        )

    initial = await project(None)
    tip = None
    for entry in initial.history_entries:
        tip = store.append(entry, branch_tip=tip)
    assert (await project(tip)).history_entries == ()
    manager.update_chat_group_id("s1", b.id)
    changed = await project(tip)
    assert changed.projected[0].reason == "changed"
    assert "原文件未迁移" in str(changed.history_entries)
    for entry in changed.history_entries:
        tip = store.append(entry, branch_tip=tip)
    assert (await project(tip)).history_entries == ()


@pytest.mark.usefixtures("offline_maintenance")
def test_move_rejects_running_foreign_and_daemon_sessions(tmp_path, monkeypatch):
    client = _make_client(tmp_path)
    group = _group(client)
    engine = get_engine()
    sid = engine.create_session("分析", user_id="u1")
    path = engine.get_session(sid).workspace_path
    # A stale SQL projection must not hide the active runner.
    state = AsyncMock(return_value=RunState(sid, "active-run", "running"))
    monkeypatch.setattr(engine.runner, "state", state)
    response = client.patch(
        f"/api/sessions/{sid}", headers=_auth(), json={"chat_group_id": group["id"]}
    )
    assert response.status_code == 409
    assert engine.get_session(sid).workspace_path == path
    state.assert_awaited_once_with(sid)
    state.return_value = RunState(sid, "finished-run", "completed")
    assert client.patch(
        f"/api/sessions/{sid}", headers=_auth("u2"), json={"chat_group_id": group["id"]}
    ).status_code in (403, 404)
    foreign = engine.create_session("其他用户", user_id="u2")
    assert (
        client.patch(
            f"/api/sessions/{foreign}",
            headers=_auth("u2"),
            json={"chat_group_id": group["id"]},
        ).status_code
        == 404
    )
    get_session_runtime_index().bind(
        session_id=sid, runtime_type="daemon", daemon_id="d1", blade_home="/tmp/test"
    )
    assert (
        client.patch(
            f"/api/sessions/{sid}", headers=_auth(), json={"chat_group_id": group["id"]}
        ).status_code
        == 409
    )


@pytest.mark.parametrize(
    "delete_files", [False, True], ids=["keep-files", "delete-files"]
)
@pytest.mark.parametrize("delete_group", [False, True], ids=["session", "group"])
@pytest.mark.usefixtures("offline_maintenance")
def test_delete_respects_file_choice(tmp_path, delete_files, delete_group):
    client = _make_client(tmp_path)
    group = _group(client)
    engine = get_engine()
    ids = [
        engine.create_session("分析", user_id="u1", chat_group_id=group["id"])
        for _ in range(2)
    ]
    path = engine.session_manager.sandbox_workspace_for_session(ids[0])
    (path / "shared.txt").write_text("shared")
    url = (
        f"/api/chat-groups/{group['id']}" if delete_group else f"/api/sessions/{ids[0]}"
    )
    if delete_files:
        url += "?delete_workspace=true"
    response = client.delete(url, headers=_auth())
    assert response.status_code == 200, response.text
    assert (path / "shared.txt").exists() is not delete_files
    assert (engine.get_session(ids[1]) is None) is delete_group
    if not delete_group:
        assert path.is_dir()  # Remaining sessions retain a valid cwd.
        (path / "next.txt").write_text("continue")
        assert (
            engine.session_manager.sandbox_workspace_for_session(ids[1]) / "next.txt"
        ).read_text() == "continue"


@pytest.mark.usefixtures("offline_maintenance")
def test_group_delete_rejects_symlink_without_deleting_target(tmp_path):
    client = _make_client(tmp_path)
    group = _group(client)
    path = get_engine().session_manager.group_workspace("u1", group["id"])
    target = tmp_path / "unrelated"
    target.mkdir()
    (target / "keep.txt").write_text("keep")
    path.rmdir()
    path.symlink_to(target, target_is_directory=True)
    response = client.delete(
        f"/api/chat-groups/{group['id']}?delete_workspace=true", headers=_auth()
    )
    assert response.status_code == 409
    assert (target / "keep.txt").exists()


@pytest.mark.asyncio
async def test_shared_workspace_runs_do_not_wait_for_each_other(tmp_path: Path):
    leases = WorkspaceLeaseRegistry()
    entered = asyncio.Event()

    async def second():
        async with leases.hold_movable(tmp_path, shared=True):
            entered.set()

    async with leases.hold_movable(tmp_path, shared=True):
        task = asyncio.create_task(second())
        await asyncio.wait_for(entered.wait(), timeout=1)
        await task


@pytest.mark.asyncio
async def test_answer_after_group_move_reloads_directory_context():
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from blade_agent.host.orchestrator.runtime_services import RuntimeQueryServices
    from blade_agent.host.prompting.builtin.runtime import load_group_workspace
    from blade_agent.host.prompting.types import (
        AssembledPrompt,
        AssemblyTrace,
        ContextLoadContext,
        ContextServices,
        PriorContext,
    )

    current = "当前分组 A；工作目录 /root/Groups/A"

    async def fetch(_ctx):
        return current

    ctx = ContextLoadContext(
        snapshot=None,
        session_id="s1",
        user_id="u1",
        loop_name="root",
        start_reason="ask-user-resume",
        services=ContextServices(group_workspace=fetch),
    )
    from dataclasses import replace

    value = await load_group_workspace(ctx)
    ctx = replace(
        ctx, prior={"chat-group-workspace": PriorContext(value=value.value, order=345)}
    )
    assembly = AssembledPrompt(
        system_prompt="system",
        contexts=(),
        trace=AssemblyTrace(system_sections=(), contexts=()),
    )
    builder = SimpleNamespace(assemble_contexts=AsyncMock(return_value=assembly))
    queries = object.__new__(RuntimeQueryServices)
    queries._prompt_builder = builder
    prompt = SimpleNamespace(assemble_context=object(), assembly=assembly)
    await queries._complete_prompt_assembly(prompt, ctx)
    builder.assemble_contexts.assert_not_awaited()
    current = "已从 A 移到 B；工作目录 /root/Groups/B，原文件未迁移"
    await queries._complete_prompt_assembly(prompt, ctx)
    builder.assemble_contexts.assert_awaited_once()


@pytest.mark.parametrize("swap_before_open", [True, False], ids=["before-open", "after-open"])
def test_clear_shared_directory_cannot_follow_swapped_symlink(tmp_path, monkeypatch, swap_before_open):
    import os
    from blade_agent.server.routes._group_workspace_files import remove_group_workspace

    workspace = tmp_path / "Groups" / "group"
    workspace.mkdir(parents=True)
    (workspace / "old.txt").write_text("old")
    target = tmp_path / "unrelated"
    target.mkdir()
    (target / "keep.txt").write_text("keep")
    moved = workspace.with_name("renamed")
    original_open = os.open

    def swap():
        workspace.rename(moved)
        workspace.symlink_to(target, target_is_directory=True)

    def open_and_swap(path, flags, *args, **kwargs):
        if path == workspace.name:
            if swap_before_open:
                swap()
            fd = original_open(path, flags, *args, **kwargs)
            if not swap_before_open:
                swap()
            return fd
        return original_open(path, flags, *args, **kwargs)

    monkeypatch.setattr(os, "open", open_and_swap)
    if swap_before_open:
        with pytest.raises(OSError):
            remove_group_workspace(workspace, keep_root=True)
    else:
        assert remove_group_workspace(workspace, keep_root=True)
        assert not (moved / "old.txt").exists()
    assert (target / "keep.txt").read_text() == "keep"


@pytest.mark.usefixtures("offline_maintenance")
def test_group_delete_keeps_files_when_a_member_joins_during_cleanup(tmp_path, monkeypatch):
    from blade_agent.server.routes import sessions

    client = _make_client(tmp_path)
    group = _group(client)
    engine = get_engine()
    engine.create_session("原会话", user_id="u1", chat_group_id=group["id"])
    path = engine.session_manager.group_workspace("u1", group["id"])
    (path / "shared.txt").write_text("keep")
    original_delete = sessions.delete_session_owned
    joined = []

    async def delete_with_new_member(*args, **kwargs):
        joined.append(engine.create_session("新会话", user_id="u1", chat_group_id=group["id"]))
        return await original_delete(*args, **kwargs)

    monkeypatch.setattr(sessions, "delete_session_owned", delete_with_new_member)
    response = client.delete(
        f"/api/chat-groups/{group['id']}?delete_workspace=true", headers=_auth()
    )
    assert response.status_code == 409, response.text
    assert engine.get_session(joined[0]).chat_group_id == group["id"]
    assert (path / "shared.txt").read_text() == "keep"
    assert client.get("/api/chat-groups", headers=_auth()).json()[0]["id"] == group["id"]


def test_rest_create_rejects_retired_template_parameter(tmp_path):
    client = _make_client(tmp_path)
    group = _group(client)
    response = client.post("/api/sessions", headers=_auth(), json={
        "chat_group_id": group["id"], "template_id": "skill_editor", "runtime_type": "sandbox"
    })
    assert response.status_code == 422, response.text
    assert any(error["loc"][-1] == "template_id" and error["type"] == "extra_forbidden" for error in response.json()["detail"])
    assert not get_engine().session_manager.index.list(user_id="u1", chat_group_id=group["id"])


@pytest.mark.asyncio
async def test_group_cd_rejects_before_copy_and_index_cannot_bypass(tmp_path):
    from unittest.mock import AsyncMock
    from blade_agent.core.runtime.types import ToolCallContext
    from blade_agent.host.sessions.manager import SessionManager
    from blade_agent.host.sessions.chat_groups import ChatGroupStore
    from blade_agent.host.tool_host.workspace import WorkspaceToolProvider

    manager = SessionManager(tmp_path / "state")
    bind_offline_history(manager)
    group = ChatGroupStore(tmp_path / "state").create("u1", "共享")
    manager.create_session("s1", "分析", user_id="u1", chat_group_id=group.id)
    source = manager.index.get("s1").workspace_path
    runner = AsyncMock()
    result = await WorkspaceToolProvider(runner, manager).call_tool(
        "CD", {"path": "/root/other", "copy_current_files": True},
        context=ToolCallContext(session_id="s1", loop_name="root", cwd=source),
    )
    assert result.is_error and "分组共享目录" in result.output
    runner.run_command.assert_not_called()
    with pytest.raises(ValueError, match="分组会话不能单独切换"):
        manager.index.update_workspace_path("s1", "/root/other")
    assert manager.index.get("s1").workspace_path == source
    assert manager.index.update_workspace_path("s1", source).workspace_path == source
    manager.update_chat_group_id("s1", None)
    assert manager.index.update_workspace_path("s1", "/root/other").workspace_path == "/root/other"


@pytest.mark.usefixtures("offline_maintenance")
def test_group_delete_preserves_session_moved_before_database_delete(tmp_path, monkeypatch):
    from unittest.mock import AsyncMock, Mock
    from types import SimpleNamespace
    from blade_agent.server.routes import sessions, chat_groups

    client = _make_client(tmp_path)
    a, b = _group(client, "A"), _group(client, "B")
    manager = get_engine().session_manager
    sid = get_engine().create_session("接力", user_id="u1", chat_group_id=a["id"])
    history = manager.history_store(sid)
    history.append({"kind": "user", "text": "保留历史"})
    original_entries = history.all_entries()
    original_delete = manager.index.delete
    cancelled = AsyncMock()
    closed_tabs = AsyncMock()
    deleted_computer = Mock()
    monkeypatch.setattr(get_engine()._resources, "cancel_session", cancelled)
    monkeypatch.setattr(sessions, "_close_session_browser_tabs", closed_tabs)
    monkeypatch.setattr(chat_groups, "get_session_computer_store", lambda: SimpleNamespace(delete_by_session=deleted_computer))

    def move_before_delete(session_id, **kwargs):
        manager.update_chat_group_id(session_id, b["id"])
        return original_delete(session_id, **kwargs)

    monkeypatch.setattr(manager.index, "delete", move_before_delete)
    response = client.delete(f"/api/chat-groups/{a['id']}?delete_workspace=true", headers=_auth())
    assert response.status_code == 409, response.text
    assert manager.index.get(sid).chat_group_id == b["id"]
    assert manager.history_store(sid).all_entries() == original_entries
    assert manager.index.get(sid).workspace_path == b["workspace_path"]
    cancelled.assert_not_called()
    closed_tabs.assert_not_called()
    deleted_computer.assert_not_called()


@pytest.mark.usefixtures("offline_maintenance")
def test_move_rechecks_running_state_at_database_write(tmp_path, monkeypatch):
    client = _make_client(tmp_path)
    group = _group(client)
    engine = get_engine()
    manager = engine.session_manager
    sid = engine.create_session("分析", user_id="u1")
    path = manager.index.get(sid).workspace_path
    original_move = manager.update_chat_group_id

    def start_before_move(session_id, group_id):
        manager.index.update_status(session_id, SessionStatus.RUNNING)
        return original_move(session_id, group_id)

    monkeypatch.setattr(manager, "update_chat_group_id", start_before_move)
    response = client.patch(f"/api/sessions/{sid}", headers=_auth(), json={"chat_group_id": group["id"]})
    assert response.status_code == 409, response.text
    assert manager.index.get(sid).chat_group_id is None
    assert manager.index.get(sid).workspace_path == path
