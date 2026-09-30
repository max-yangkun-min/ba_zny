from __future__ import annotations

import asyncio
import json
import shutil
import subprocess
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from tests._helpers.app_runtime import offline_maintenance as offline_maintenance
from tests._helpers.history import bind_offline_history
from auth_test_utils import get_current_auth_harness
from blade_agent.core.protocols.execution import ExecuteResult
from blade_agent.core.runtime.types import ToolCallContext
from blade_agent.host.agent_board.git_runner import LocalGitRunner, SandboxGitRunner
from blade_agent.host.agent_board.task_workspace import (
    TaskWorkspace,
    cleanup_task_workspace,
    enrich_task_handoff,
    prepare_task_workspace,
    reopen_task_workspace,
    task_workspace_is_registered,
    validate_task_handoff,
)
from blade_agent.host.agent_board.models import (
    AgentBoardProject,
    AgentBoardTask,
    AgentBoardTaskStatus,
)
from blade_agent.host.execution.workspace_lease import WorkspaceLeaseRegistry
from blade_agent.host.engine import Engine
from blade_agent.host.sessions import SessionIndex, SessionManager
from blade_agent.host.tool_host.workspace import WorkspaceToolProvider
from blade_agent.server.app import create_app
from blade_agent.server.deps import (
    get_agent_board_store,
    get_engine,
    get_session_runtime_index,
    get_user_db,
)
from blade_agent.server.routes import agent_board as agent_board_routes
from blade_agent.server.routes import sessions as session_routes
from blade_agent.server.routes._agent_board_messages import (
    ProjectBootstrapOrigin,
    build_headless_message,
)
from blade_agent.server.routes import agent_board_git as agent_board_git_routes
from blade_agent.server.routes import (
    _agent_board_runtime_binding as runtime_binding_routes,
)
from blade_agent.server.routes import _agent_board_notify as board_notify
from blade_agent.server.routes._agent_board_runtime_binding import ProjectRuntime


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


async def _async_runtime(runtime: ProjectRuntime) -> ProjectRuntime:
    return runtime


async def _async_project_runtime(project, runtime: ProjectRuntime):  # noqa: ANN001, ANN201
    return project, runtime


@pytest.mark.asyncio
async def test_sandbox_runtime_resolves_home_asynchronously(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class FakeEngine:
        async def ensure_user_home_async(self, user_id: str) -> Path:
            assert user_id == "u1"
            return tmp_path

        def _ensure_user_home(self, _user_id: str) -> Path:
            raise AssertionError("不应在事件循环中同步解析用户目录")

    monkeypatch.setattr(runtime_binding_routes, "get_engine", FakeEngine)

    runtime = await runtime_binding_routes._sandbox_runtime("u1")

    assert runtime.host_home == tmp_path.resolve()


@pytest.mark.asyncio
async def test_daemon_workspace_uses_web_directory_browser(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime = ProjectRuntime(
        runtime_type="daemon",
        home_path="/opt/blade-workspace",
        daemon_id="desktop-a",
        daemon_os="linux",
        browse_roots=("/mnt/projects", "/srv/shared"),
    )
    calls: list[tuple[str, dict[str, object]]] = []

    async def fake_daemon_request(
        _runtime: ProjectRuntime,
        method: str,
        params: dict[str, object],
        **_kwargs: object,
    ) -> object:
        calls.append((method, params))
        if method == "list_roots":
            return ["/mnt/projects", "/srv/shared"]
        return [
            {"name": "projects", "is_dir": True},
            {"name": "notes.txt", "is_dir": False},
        ]

    monkeypatch.setattr(
        agent_board_routes,
        "default_project_runtime",
        lambda _user_id: _async_runtime(runtime),
    )
    monkeypatch.setattr(
        agent_board_routes,
        "daemon_request",
        fake_daemon_request,
    )
    workspace_runtime = await agent_board_routes.get_workspace_runtime("u1")
    directories = await agent_board_routes.list_dir("/mnt/projects", "u1")

    assert workspace_runtime == {
        "runtime_type": "daemon",
        "home_path": "/opt/blade-workspace",
        "os": "linux",
        "browse_roots": [
            "/mnt/projects",
            "/srv/shared",
        ],
    }
    assert directories == [
        {
            "name": "projects",
            "path": "/mnt/projects/projects",
            "is_dir": True,
        },
        {
            "name": "notes.txt",
            "path": "/mnt/projects/notes.txt",
            "is_dir": False,
        },
    ]
    assert calls == [
        ("list_roots", {}),
        ("list_dir", {"path": "/mnt/projects"}),
    ]


@pytest.mark.asyncio
async def test_daemon_workspace_falls_back_for_legacy_daemon(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime = ProjectRuntime(
        runtime_type="daemon",
        home_path="/opt/blade-workspace",
        daemon_id="desktop-a",
        daemon_os="linux",
        browse_roots=(
            "/opt/blade-workspace",
            "/opt/blade-workspace",
            "/srv/shared",
        ),
    )

    async def unsupported_list_roots(
        _runtime: ProjectRuntime,
        _method: str,
        _params: dict[str, object],
        **_kwargs: object,
    ) -> object:
        raise HTTPException(400, "unknown method")

    monkeypatch.setattr(
        agent_board_routes,
        "default_project_runtime",
        lambda _user_id: _async_runtime(runtime),
    )
    monkeypatch.setattr(
        agent_board_routes,
        "daemon_request",
        unsupported_list_roots,
    )

    workspace_runtime = await agent_board_routes.get_workspace_runtime("u1")

    assert workspace_runtime["browse_roots"] == [
        "/opt/blade-workspace",
        "/srv/shared",
    ]


def test_daemon_runtime_uses_registered_browse_roots(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    instance = SimpleNamespace(
        user_id="u1",
        label="工作电脑",
        os="linux",
    )
    connection = SimpleNamespace(
        user_home="/opt/blade-workspace",
        workspace="/opt/blade-workspace",
        allowed_paths=["~/", "/srv/shared"],
    )
    monkeypatch.setattr(
        runtime_binding_routes,
        "get_daemon_store",
        lambda: SimpleNamespace(get_instance=lambda _daemon_id: instance),
    )
    monkeypatch.setattr(
        runtime_binding_routes,
        "get_daemon_registry",
        lambda: SimpleNamespace(get=lambda _daemon_id: connection),
    )

    runtime = runtime_binding_routes._daemon_runtime("u1", "desktop-a")

    assert runtime.browse_roots == (
        "/opt/blade-workspace",
        "/opt/blade-workspace",
        "/srv/shared",
    )


@pytest.mark.asyncio
async def test_daemon_route_command_prepares_execution(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime = ProjectRuntime(
        runtime_type="daemon",
        home_path="/home/alice",
        daemon_id="desktop-a",
        daemon_os="linux",
    )
    calls: list[tuple[str, dict[str, object]]] = []

    async def fake_daemon_request(
        _runtime: ProjectRuntime,
        method: str,
        params: dict[str, object],
        **_kwargs: object,
    ) -> object:
        calls.append((method, params))
        return {"exit_code": 0, "output": "ok"}

    monkeypatch.setattr(
        runtime_binding_routes,
        "daemon_request",
        fake_daemon_request,
    )

    result = await runtime_binding_routes.daemon_execute_command(
        runtime,
        command="git status",
        cwd="/home/alice/project",
        timeout=20,
    )

    assert result == {"exit_code": 0, "output": "ok"}
    assert [method for method, _params in calls] == [
        "prepare_execution",
        "execute_command",
    ]
    execution_id = calls[0][1]["execution_id"]
    assert calls[1][1] == {
        "execution_id": execution_id,
        "command": "git status",
        "cwd": "/home/alice/project",
        "timeout_sec": 20,
        "env": None,
    }


def test_porcelain_z_paths_keep_unicode_and_project_prefix() -> None:
    output = (
        " M app/中文 文档.txt\0?? app/未跟踪.txt\0R  app/新名称.txt\0app/旧名称.txt\0"
    )

    changes, total = agent_board_routes._parse_porcelain_status(
        output,
        path_prefix="app/",
    )

    assert total == 3
    assert changes == [
        {
            "path": "中文 文档.txt",
            "index_status": " ",
            "worktree_status": "M",
            "status": "modified",
        },
        {
            "path": "未跟踪.txt",
            "index_status": "?",
            "worktree_status": "?",
            "status": "untracked",
        },
        {
            "path": "新名称.txt",
            "index_status": "R",
            "worktree_status": " ",
            "status": "staged",
        },
    ]


def test_porcelain_status_caps_changes_but_still_counts_everything() -> None:
    """未跟踪文件几十万条时，只返回上限内的部分，总数照实给。"""
    output = "\0".join([" M tracked.txt"] + [f"?? u{i}.txt" for i in range(50)])

    changes, total = agent_board_routes._parse_porcelain_status(output, limit=10)

    assert total == 51
    assert len(changes) == 10
    # git 先输出已跟踪的变更再输出未跟踪的，所以截断只会丢未跟踪文件，
    # `_needs_change_stats` 在截断后的列表上判断仍然准确。
    assert changes[0]["path"] == "tracked.txt"
    assert agent_board_git_routes._needs_change_stats(changes) is True


def test_porcelain_status_without_limit_keeps_every_record() -> None:
    output = "\0".join(f"?? u{i}.txt" for i in range(50))

    changes, total = agent_board_routes._parse_porcelain_status(output)

    assert total == 50
    assert len(changes) == 50


@pytest.mark.asyncio
async def test_daemon_project_bootstrap_uses_project_workspace_without_init_session(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project = AgentBoardProject(
        id=1,
        user_id="u1",
        name="桌面项目",
        description="",
        workspace_path=r"C:\Users\alice\projects\portal",
        create_mode="local",
        status="pending",
        created_at="2026-07-23T00:00:00+00:00",
        updated_at="2026-07-23T00:00:00+00:00",
    )
    runtime = ProjectRuntime(
        runtime_type="daemon",
        home_path=r"C:\Users\alice",
        daemon_id="desktop-a",
        daemon_os="windows",
    )
    bound: list[tuple[str, ProjectRuntime]] = []
    captured: dict[str, object] = {}

    def fake_bind(session_id: str, selected_runtime: ProjectRuntime) -> None:
        bound.append((session_id, selected_runtime))

    async def fake_bootstrap(
        _project: AgentBoardProject,
        _user_id: str,
        **kwargs: object,
    ) -> str:
        captured.update(kwargs)
        bind_runtime = kwargs["bind_runtime"]
        assert callable(bind_runtime)
        bind_runtime("project-session")
        return "project-session"

    monkeypatch.setattr(
        agent_board_routes,
        "bind_session_runtime_record",
        fake_bind,
    )
    monkeypatch.setattr(
        agent_board_routes,
        "start_project_bootstrap",
        fake_bootstrap,
    )

    session_id = await agent_board_routes._start_project_bootstrap(
        project,
        "u1",
        runtime=runtime,
    )

    assert session_id == "project-session"
    assert captured["workspace_path"] == project.workspace_path
    assert captured["materialize_workspace"] is False
    assert bound == [("project-session", runtime)]


class LocalCommandRunner:
    @property
    def workspace_root(self) -> Path:
        return Path("/")

    async def run_command(
        self,
        command: str,
        *,
        cwd: str = ".",
        timeout: float = 120,
        env=None,  # noqa: ANN001
    ) -> ExecuteResult:
        result = subprocess.run(
            command,
            shell=True,
            cwd=cwd,
            capture_output=True,
            text=True,
            timeout=timeout,
            env=env,
            check=False,
        )
        return ExecuteResult(
            output=result.stdout + result.stderr,
            exit_code=result.returncode,
        )


class RecordingCommandRunner(LocalCommandRunner):
    def __init__(self) -> None:
        self.commands: list[str] = []

    async def run_command(
        self,
        command: str,
        *,
        cwd: str = ".",
        timeout: float = 120,
        env=None,  # noqa: ANN001
    ) -> ExecuteResult:
        self.commands.append(command)
        return await super().run_command(
            command,
            cwd=cwd,
            timeout=timeout,
            env=env,
        )


def _git(cwd: Path, *args: str) -> str:
    result = subprocess.run(
        ["git", "-C", str(cwd), *args],
        capture_output=True,
        text=True,
        check=True,
    )
    return result.stdout.strip()


def _client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "server"
    skills = tmp_path / "skills"
    workspace.mkdir()
    skills.mkdir()
    return TestClient(create_app(workspace=workspace, skills_path=skills))


def _auth(user_id: str = "u1") -> dict[str, str]:
    get_user_db().ensure_casdoor_user(user_id, f"user-{user_id}")
    token = get_current_auth_harness().issue_token(
        sub=user_id,
        preferred_username=f"user-{user_id}",
    )
    return {"Authorization": f"Bearer {token}"}


@pytest.mark.asyncio
async def test_cd_copies_all_files_and_persists_workspace_change(
    tmp_path: Path,
) -> None:
    state_root = tmp_path / "state"
    user_home = tmp_path / "home"
    source = user_home / "智能助手工作空间" / "s1"
    target = user_home / "projects" / "readable-app"
    source.mkdir(parents=True)
    target.mkdir(parents=True)
    (source / "main.txt").write_text("hello", encoding="utf-8")
    (source / ".env.example").write_text("A=1", encoding="utf-8")

    manager = SessionManager(state_root, index=SessionIndex(state_root))
    bind_offline_history(manager)
    local_writer = manager._history_writer
    event_loop_thread = threading.get_ident()

    def off_loop_writer(*args):
        assert threading.get_ident() != event_loop_thread
        return local_writer(*args)

    manager.set_history_writer(off_loop_writer)
    manager.register_user_home("u1", user_home)
    manager.index.create(
        session_id="s1",
        intent="普通对话",
        user_id="u1",
        is_persistent=True,
        workspace_path=str(source),
    )
    runner = RecordingCommandRunner()
    provider = WorkspaceToolProvider(runner, manager)
    result = await provider.call_tool(
        "CD",
        {"path": str(target), "copy_current_files": True},
        context=ToolCallContext(
            session_id="s1",
            loop_name="root",
            cwd=str(source),
            tool_call_id="call-1",
        ),
    )

    assert not result.is_error
    assert manager.index.get("s1").workspace_path == str(target)  # type: ignore[union-attr]
    assert (target / "main.txt").read_text(encoding="utf-8") == "hello"
    assert (target / ".env.example").exists()
    assert any(
        command.startswith("bash -o pipefail -c ") for command in runner.commands
    )
    change = json.loads(result.output)
    assert change["changed"] is True
    assert manager.history_store("s1").entries()[-1]["kind"] == "workspace_change"


@pytest.mark.asyncio
async def test_runner_cd_defers_workspace_state_until_record_is_appended(tmp_path: Path) -> None:
    source = tmp_path / "source"
    target = tmp_path / "target"
    source.mkdir()
    target.mkdir()
    manager = SessionManager(tmp_path / "state", index=SessionIndex(tmp_path / "state"))
    manager.index.create(session_id="s1", intent="普通对话", workspace_path=str(source))
    result = await WorkspaceToolProvider(LocalCommandRunner(), manager).call_for_runner(
        "CD", {"path": str(target), "copy_current_files": False},
        context=ToolCallContext(session_id="s1", loop_name="root", cwd=str(source), tool_call_id="call-1"),
    )
    assert not result.is_error
    assert result.metadata["workspace_change"]["to"] == str(target)
    assert manager.index.get("s1").workspace_path == str(source)
    assert not any(entry["kind"] == "workspace_change" for entry in manager.history_store("s1").entries())


@pytest.mark.asyncio
async def test_cd_rejects_copying_workspace_into_its_descendant(
    tmp_path: Path,
) -> None:
    source = tmp_path / "workspace"
    target = source / "archive"
    target.mkdir(parents=True)
    (source / "main.txt").write_text("hello", encoding="utf-8")
    manager = SessionManager(tmp_path / "state", index=SessionIndex(tmp_path / "state"))
    manager.index.create(
        session_id="s1",
        intent="普通对话",
        workspace_path=str(source),
    )
    provider = WorkspaceToolProvider(LocalCommandRunner(), manager)

    result = await provider.call_tool(
        "CD",
        {"path": str(target), "copy_current_files": True},
        context=ToolCallContext(
            session_id="s1",
            loop_name="root",
            cwd=str(source),
        ),
    )

    assert result.is_error
    assert "子目录" in result.output
    assert not (target / "archive").exists()
    assert manager.index.get("s1").workspace_path == str(source)  # type: ignore[union-attr]


@pytest.mark.asyncio
async def test_concurrent_cd_copy_serializes_shared_target(
    tmp_path: Path,
) -> None:
    source_a = tmp_path / "source-a"
    source_b = tmp_path / "source-b"
    target = tmp_path / "target"
    source_a.mkdir()
    source_b.mkdir()
    target.mkdir()
    (source_a / "app.txt").write_text("from-a", encoding="utf-8")
    (source_b / "app.txt").write_text("from-b", encoding="utf-8")
    state_root = tmp_path / "state"
    manager = SessionManager(state_root, index=SessionIndex(state_root))
    bind_offline_history(manager)
    manager.index.create(session_id="s1", intent="A", workspace_path=str(source_a))
    manager.index.create(session_id="s2", intent="B", workspace_path=str(source_b))
    leases = WorkspaceLeaseRegistry()
    provider = WorkspaceToolProvider(
        LocalCommandRunner(),
        manager,
        workspace_leases=leases,
    )

    results = await asyncio.gather(
        provider.call_tool(
            "CD",
            {"path": str(target), "copy_current_files": True},
            context=ToolCallContext(
                session_id="s1",
                loop_name="root",
                cwd=str(source_a),
            ),
        ),
        provider.call_tool(
            "CD",
            {"path": str(target), "copy_current_files": True},
            context=ToolCallContext(
                session_id="s2",
                loop_name="root",
                cwd=str(source_b),
            ),
        ),
    )

    assert sum(result.is_error for result in results) == 1
    assert (target / "app.txt").read_text(encoding="utf-8") in {
        "from-a",
        "from-b",
    }

    blocked_target = tmp_path / "active-target"
    blocked_target.mkdir()
    async with leases.hold(blocked_target):
        blocked = await provider.call_tool(
            "CD",
            {"path": str(blocked_target), "copy_current_files": True},
            context=ToolCallContext(
                session_id="s1",
                loop_name="root",
                cwd=str(source_a),
            ),
        )
    assert blocked.is_error
    assert "另一个会话使用" in blocked.output


@pytest.mark.asyncio
async def test_cli_project_creation_streams_workspace_change_projection(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    emitted: list[tuple[str, dict[str, object], str]] = []

    class FakeSocket:
        async def emit(
            self,
            event: str,
            payload: dict[str, object],
            *,
            room: str,
        ) -> None:
            emitted.append((event, payload, room))

    monkeypatch.setattr(
        agent_board_routes,
        "get_socketio_server",
        lambda: FakeSocket(),
    )
    monkeypatch.setattr(
        agent_board_routes,
        "get_engine",
        lambda: SimpleNamespace(get_session_sandbox=lambda _session_id: None),
    )
    monkeypatch.setattr(
        agent_board_routes,
        "get_session_runtime_index",
        lambda: SimpleNamespace(get=lambda _session_id: None),
    )
    change: dict[str, object] = {
        "from": "/root/智能助手工作空间/s1",
        "to": "/root/projects/portal",
        "source": "cli:blade",
        "project_id": 7,
        "project_name": "Portal",
        "files_copied": 2,
    }

    await agent_board_routes._notify_workspace_change("s1", change)

    event, payload, room = emitted[0]
    assert event == "turn:events"
    assert room == "s1"
    assert payload["events"] == [
        {
            "type": "workspace:changed",
            "payload": {
                "loop_name": "root",
                "function": {"name": "blade project create"},
                "workspace_change": change,
            },
        }
    ]
    assert all(name != "system:notification" for name, _payload, _room in emitted)
    updated = next(payload for name, payload, _room in emitted if name == "session:updated")
    assert updated == {
        "session_id": "s1",
        "workspace_path": "/root/projects/portal",
        "project_id": 7,
        "project_name": "Portal",
    }


@pytest.mark.asyncio
async def test_cd_rejects_project_session_without_changing_workspace(
    tmp_path: Path,
) -> None:
    source = tmp_path / "source"
    target = tmp_path / "target"
    source.mkdir()
    target.mkdir()
    manager = SessionManager(tmp_path / "state")
    manager.index.create(
        session_id="s1",
        intent="项目会话",
        workspace_path=str(source),
    )
    manager.set_project_workspace_resolver(
        lambda session_id: "/root/projects/fixed" if session_id == "s1" else None
    )

    result = await WorkspaceToolProvider(LocalCommandRunner(), manager).call_tool(
        "CD",
        {"path": str(target), "copy_current_files": False},
        context=ToolCallContext(
            session_id="s1",
            loop_name="root",
            cwd=str(source),
        ),
    )

    assert result.is_error
    assert "已属于项目" in result.output
    assert manager.index.get("s1").workspace_path == str(source)  # type: ignore[union-attr]


@pytest.mark.asyncio
async def test_cd_rejects_child_agent_without_changing_workspace(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    manager = SessionManager(workspace, index=SessionIndex(workspace))
    manager.index.create(
        session_id="s1",
        intent="普通对话",
        workspace_path=str(workspace),
    )

    result = await WorkspaceToolProvider(LocalCommandRunner(), manager).call_tool(
        "CD",
        {"path": str(tmp_path), "copy_current_files": False},
        context=ToolCallContext(
            session_id="s1",
            loop_name="child-1",
            cwd=str(workspace),
        ),
    )

    assert result.is_error
    assert "只有主智能体" in result.output
    assert manager.index.get("s1").workspace_path == str(workspace)  # type: ignore[union-attr]


@pytest.mark.asyncio
async def test_task_workspace_uses_shared_mode_for_non_git_and_dirty_git(
    tmp_path: Path,
) -> None:
    project = tmp_path / "project"
    project.mkdir()
    shared = await prepare_task_workspace(
        git=LocalGitRunner(),
        user_home=tmp_path,
        project_workspace=project,
        visible_project_workspace="/root/project",
        project_id=1,
        task_id=2,
    )
    assert shared.mode == "shared_workspace"
    assert shared.serial_reason == "non_git"
    assert shared.changes_already_applied is True

    _git(project, "init")
    _git(project, "config", "user.email", "test@example.com")
    _git(project, "config", "user.name", "Test")
    (project / "a.txt").write_text("one", encoding="utf-8")
    _git(project, "add", "a.txt")
    _git(project, "commit", "-m", "init")
    (project / "a.txt").write_text("dirty", encoding="utf-8")

    dirty = await prepare_task_workspace(
        git=LocalGitRunner(),
        user_home=tmp_path,
        project_workspace=project,
        visible_project_workspace="/root/project",
        project_id=1,
        task_id=3,
    )
    assert dirty.mode == "shared_workspace"
    assert dirty.serial_reason == "dirty"


@pytest.mark.asyncio
async def test_project_subdirectory_uses_enclosing_git_repository(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    repository = tmp_path / "repository"
    repository.mkdir()
    _git(repository, "init")
    project_root = repository / "packages" / "portal"
    project_root.mkdir(parents=True)
    project = SimpleNamespace(workspace_path="/root/repository/packages/portal")
    runtime = ProjectRuntime(
        runtime_type="sandbox",
        home_path="/root",
        host_home=tmp_path,
    )

    assert await agent_board_routes._is_git_worktree(project_root)
    monkeypatch.setattr(
        agent_board_git_routes,
        "_daemon_project",
        lambda *_args: _async_project_runtime(project, runtime),
    )
    monkeypatch.setattr(
        agent_board_git_routes,
        "_resolve_project_root",
        lambda *_args: (project, tmp_path, project_root),
    )

    result = await agent_board_git_routes.init_project_git(7, "u1")

    assert result == {"ok": True}
    assert not (project_root / ".git").exists()
    assert _git(project_root, "rev-parse", "--show-toplevel") == str(repository)


@pytest.mark.asyncio
async def test_project_subdirectory_git_actions_do_not_touch_siblings(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    repository = tmp_path / "repository"
    project_root = repository / "packages" / "portal"
    sibling_root = repository / "packages" / "sibling"
    project_root.mkdir(parents=True)
    sibling_root.mkdir(parents=True)
    _git(repository, "init")
    _git(repository, "config", "user.email", "test@example.com")
    _git(repository, "config", "user.name", "Test")
    (project_root / "app.txt").write_text("base", encoding="utf-8")
    (sibling_root / "other.txt").write_text("base", encoding="utf-8")
    _git(repository, "add", "-A")
    _git(repository, "commit", "-m", "init")
    (project_root / "app.txt").write_text("project", encoding="utf-8")
    (sibling_root / "other.txt").write_text("sibling", encoding="utf-8")
    project = SimpleNamespace(workspace_path="/root/repository/packages/portal")
    runtime = ProjectRuntime(
        runtime_type="sandbox",
        home_path="/root",
        host_home=tmp_path,
    )
    monkeypatch.setattr(
        agent_board_git_routes,
        "_daemon_project",
        lambda *_args: _async_project_runtime(project, runtime),
    )
    monkeypatch.setattr(
        agent_board_git_routes,
        "_resolve_project_root",
        lambda *_args: (project, tmp_path, project_root),
    )

    status = await agent_board_git_routes.get_project_git_status(7, "u1")
    assert [change["path"] for change in status["changes"]] == ["app.txt"]

    await agent_board_git_routes.stage_project_changes(7, "u1")
    assert _git(repository, "diff", "--cached", "--name-only") == (
        "packages/portal/app.txt"
    )
    assert _git(repository, "status", "--porcelain", "--", "packages/sibling")

    _git(repository, "add", "packages/sibling/other.txt")
    with pytest.raises(HTTPException, match="其他文件夹"):
        await agent_board_git_routes.commit_and_push_project(
            7,
            agent_board_git_routes.CommitProjectRequest(message="项目修改"),
            "u1",
        )


@pytest.mark.asyncio
async def test_project_status_expands_untracked_files_in_enclosing_repository(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    repository = tmp_path / "repository"
    project_root = repository / "packages" / "portal"
    project_root.mkdir(parents=True)
    _git(repository, "init")
    (project_root / "src").mkdir()
    (project_root / "src" / "app.txt").write_text("new", encoding="utf-8")
    project = SimpleNamespace(workspace_path="/root/repository/packages/portal")
    runtime = ProjectRuntime(
        runtime_type="sandbox",
        home_path="/root",
        host_home=tmp_path,
    )
    monkeypatch.setattr(
        agent_board_git_routes,
        "_daemon_project",
        lambda *_args: _async_project_runtime(project, runtime),
    )
    monkeypatch.setattr(
        agent_board_git_routes,
        "_resolve_project_root",
        lambda *_args: (project, tmp_path, project_root),
    )

    status = await agent_board_git_routes.get_project_git_status(7, "u1")

    assert [change["path"] for change in status["changes"]] == ["src/app.txt"]


@pytest.mark.asyncio
async def test_workspace_lease_serializes_foreground_runs(tmp_path: Path) -> None:
    leases = WorkspaceLeaseRegistry()
    workspace = tmp_path / "project"
    workspace.mkdir()
    first_entered = asyncio.Event()
    release_first = asyncio.Event()
    order: list[str] = []

    async def first() -> None:
        async with leases.hold(workspace):
            order.append("first-enter")
            first_entered.set()
            await release_first.wait()
            order.append("first-leave")

    async def second() -> None:
        await first_entered.wait()
        async with leases.hold(workspace):
            order.append("second-enter")

    first_task = asyncio.create_task(first())
    second_task = asyncio.create_task(second())
    await first_entered.wait()
    await asyncio.sleep(0)
    assert order == ["first-enter"]
    release_first.set()
    await asyncio.gather(first_task, second_task)
    assert order == ["first-enter", "first-leave", "second-enter"]


@pytest.mark.asyncio
async def test_workspace_lease_moves_to_changed_workspace(tmp_path: Path) -> None:
    leases = WorkspaceLeaseRegistry()
    original = tmp_path / "original"
    changed = tmp_path / "changed"
    original.mkdir()
    changed.mkdir()
    original_waiter_entered = asyncio.Event()
    changed_waiter_entered = asyncio.Event()

    async with leases.hold_movable(original) as lease:

        async def wait_for_original() -> None:
            async with leases.hold(original):
                original_waiter_entered.set()

        original_waiter = asyncio.create_task(wait_for_original())
        await asyncio.sleep(0)
        assert not original_waiter_entered.is_set()

        await lease.move(changed, runtime_binding="sandbox")
        await asyncio.wait_for(original_waiter_entered.wait(), timeout=1)

        async def wait_for_changed() -> None:
            async with leases.hold(changed):
                changed_waiter_entered.set()

        changed_waiter = asyncio.create_task(wait_for_changed())
        await asyncio.sleep(0)
        assert not changed_waiter_entered.is_set()

    await asyncio.wait_for(changed_waiter_entered.wait(), timeout=1)
    await asyncio.gather(original_waiter, changed_waiter)


@pytest.mark.asyncio
async def test_clean_git_task_uses_temporary_worktree_and_keeps_branch(
    tmp_path: Path,
) -> None:
    project = tmp_path / "project"
    project.mkdir()
    _git(project, "init")
    _git(project, "config", "user.email", "test@example.com")
    _git(project, "config", "user.name", "Test")
    (project / "a.txt").write_text("one", encoding="utf-8")
    _git(project, "add", "a.txt")
    _git(project, "commit", "-m", "init")

    workspace = await prepare_task_workspace(
        git=LocalGitRunner(),
        user_home=tmp_path,
        project_workspace=project,
        visible_project_workspace="/root/project",
        project_id=7,
        task_id=9,
    )
    assert workspace.mode == "git_worktree"
    worktree = tmp_path / workspace.worktree_root.removeprefix("/root/")
    assert worktree.is_dir()
    assert task_workspace_is_registered(workspace, user_home=tmp_path)
    assert "/.blade/worktrees/7/" in workspace.workspace_path

    (worktree / "a.txt").write_text("two", encoding="utf-8")
    assert "未提交" in (
        await validate_task_handoff(workspace, git=LocalGitRunner(), user_home=tmp_path)
        or ""
    )
    _git(worktree, "add", "a.txt")
    _git(worktree, "commit", "-m", "task")
    assert (
        await validate_task_handoff(workspace, git=LocalGitRunner(), user_home=tmp_path)
        is None
    )
    handoff = await enrich_task_handoff(
        workspace, git=LocalGitRunner(), user_home=tmp_path
    )
    assert handoff.head_sha and handoff.head_sha != handoff.base_sha
    assert handoff.target_branch == _git(
        project, "symbolic-ref", "--quiet", "--short", "HEAD"
    )
    assert handoff.target_head_sha == handoff.base_sha
    assert handoff.target_branch_changed is False
    assert handoff.commit_count == 1
    assert "a.txt" in handoff.diffstat
    assert len(handoff.repo_identity) == 64
    assert handoff.repo_root == "/root/project"
    assert handoff.worktree_root.startswith("/root/.blade/worktrees/7/")
    assert handoff.changes_already_applied is False

    cleanup_task_workspace(handoff, user_home=tmp_path)
    assert not worktree.exists()
    assert not task_workspace_is_registered(handoff, user_home=tmp_path)
    assert _git(project, "rev-parse", "--verify", handoff.branch) == handoff.head_sha

    await reopen_task_workspace(handoff, git=LocalGitRunner(), user_home=tmp_path)
    assert task_workspace_is_registered(handoff, user_home=tmp_path)
    assert (worktree / "a.txt").read_text(encoding="utf-8") == "two"
    cleanup_task_workspace(handoff, user_home=tmp_path)


@pytest.mark.asyncio
async def test_sandbox_git_runner_speaks_container_paths(tmp_path: Path) -> None:
    """沙盒里的 git 只认 /root 路径，回来的输出要滤掉提示行。

    Git 会把执行时看到的绝对路径写进 worktree 元数据。在沙盒里跑，写下的就是智能体
    之后要用的那套路径；换成服务端的宿主机路径，智能体的每条 git 命令都会得到
    "not a git repository"。
    """
    calls: list[tuple[str, str]] = []
    result = ExecuteResult(output="", exit_code=0)

    async def execute(command: str, cwd: str, timeout: float) -> ExecuteResult:
        calls.append((command, cwd))
        return result

    home = tmp_path / "home"
    workspace = home / "智能助手工作空间" / "app"
    workspace.mkdir(parents=True)
    runner = SandboxGitRunner(execute, user_home=home)

    assert runner.path(home) == "/root"
    assert runner.path(workspace) == "/root/智能助手工作空间/app"

    result = ExecuteResult(
        output="warning: 忽略这行\n/root/智能助手工作空间/app",
        exit_code=0,
    )
    assert await runner.run(workspace, "rev-parse", "--show-toplevel") == (
        "/root/智能助手工作空间/app"
    )
    command, cwd = calls[-1]
    assert cwd == "/root/智能助手工作空间/app"
    # 仓库自带的钩子由项目内容决定，平台的维护命令不执行它。
    assert command == "git -c core.hooksPath=/dev/null rev-parse --show-toplevel"

    result = ExecuteResult(output="fatal: 坏了", exit_code=128)
    assert await runner.run(workspace, "status", check=False) == ""
    with pytest.raises(RuntimeError, match="坏了"):
        await runner.run(workspace, "status")

    result = ExecuteResult(output="", exit_code=None, timed_out=True)
    with pytest.raises(RuntimeError, match="超时"):
        await runner.run(workspace, "status")


@pytest.mark.asyncio
async def test_task_worktree_cleanup_removes_metadata_without_git(
    tmp_path: Path,
) -> None:
    """清理只删文件，并且认得沙盒视角写下的 /root 指针。

    孤儿清理在服务启动时遍历所有用户，那时没有沙盒可借，所以清理不能依赖
    "服务端和沙盒看到的绝对路径一致"，也不该为此再对用户仓库跑 git。
    """
    home = tmp_path / "home"
    project = home / "project"
    project.mkdir(parents=True)
    _git(project, "init")
    _git(project, "config", "user.email", "test@example.com")
    _git(project, "config", "user.name", "Test")
    (project / "a.txt").write_text("one", encoding="utf-8")
    _git(project, "add", "a.txt")
    _git(project, "commit", "-m", "init")

    workspace = await prepare_task_workspace(
        git=LocalGitRunner(),
        user_home=home,
        project_workspace=project,
        visible_project_workspace="/root/project",
        project_id=7,
        task_id=9,
    )
    worktree = home / workspace.worktree_root.removeprefix("/root/")
    metadata = Path(_git(worktree, "rev-parse", "--absolute-git-dir"))
    assert metadata.parent.name == "worktrees"

    # Git 操作搬进沙盒后，指针写的会是容器里的绝对路径。
    (worktree / ".git").write_text(
        f"gitdir: /root/{metadata.relative_to(home).as_posix()}\n",
        encoding="utf-8",
    )
    assert task_workspace_is_registered(workspace, user_home=home)

    cleanup_task_workspace(workspace, user_home=home)
    assert not worktree.exists()
    assert not metadata.exists()
    assert not task_workspace_is_registered(workspace, user_home=home)
    assert str(worktree) not in _git(project, "worktree", "list")
    # 分支要留给主智能体接手。
    assert _git(project, "rev-parse", "--verify", workspace.branch)


@pytest.mark.asyncio
async def test_task_handoff_rejects_commits_on_another_branch(tmp_path: Path) -> None:
    project = tmp_path / "project"
    project.mkdir()
    _git(project, "init")
    _git(project, "config", "user.email", "test@example.com")
    _git(project, "config", "user.name", "Test")
    (project / "a.txt").write_text("one", encoding="utf-8")
    _git(project, "add", "a.txt")
    _git(project, "commit", "-m", "init")
    workspace = await prepare_task_workspace(
        git=LocalGitRunner(),
        user_home=tmp_path,
        project_workspace=project,
        visible_project_workspace="/root/project",
        project_id=7,
        task_id=10,
    )
    worktree = tmp_path / workspace.worktree_root.removeprefix("/root/")
    _git(worktree, "switch", "-c", "unexpected")
    (worktree / "a.txt").write_text("two", encoding="utf-8")
    _git(worktree, "add", "a.txt")
    _git(worktree, "commit", "-m", "task")

    error = await validate_task_handoff(
        workspace, git=LocalGitRunner(), user_home=tmp_path
    )

    assert error is not None
    assert workspace.branch in error
    cleanup_task_workspace(workspace, user_home=tmp_path)


@pytest.mark.asyncio
async def test_task_handoff_records_target_movement_with_unchanged_task_branch(
    tmp_path: Path,
) -> None:
    project = tmp_path / "project"
    project.mkdir()
    _git(project, "init")
    _git(project, "config", "user.email", "test@example.com")
    _git(project, "config", "user.name", "Test")
    (project / "a.txt").write_text("one", encoding="utf-8")
    _git(project, "add", "a.txt")
    _git(project, "commit", "-m", "init")
    workspace = await prepare_task_workspace(
        git=LocalGitRunner(),
        user_home=tmp_path,
        project_workspace=project,
        visible_project_workspace="/root/project",
        project_id=7,
        task_id=11,
    )
    _git(project, "tag", workspace.target_branch, workspace.base_sha)
    (project / "a.txt").write_text("changed on target", encoding="utf-8")
    _git(project, "add", "a.txt")
    _git(project, "commit", "-m", "unexpected target commit")

    assert (
        await validate_task_handoff(workspace, git=LocalGitRunner(), user_home=tmp_path)
        is None
    )
    handoff = await enrich_task_handoff(
        workspace, git=LocalGitRunner(), user_home=tmp_path
    )

    assert handoff.head_sha == handoff.base_sha
    assert handoff.commit_count == 0
    assert handoff.target_head_sha != handoff.base_sha
    assert handoff.target_branch_changed is True
    cleanup_task_workspace(workspace, user_home=tmp_path)


def test_headless_task_message_keeps_agent_in_prepared_workspace() -> None:
    project = AgentBoardProject(
        id=7,
        user_id="u1",
        name="Task Repo",
        description="",
        workspace_path="/root/projects/main-workspace",
        create_mode="local",
        status="running",
        created_at="2026-01-01T00:00:00+00:00",
        updated_at="2026-01-01T00:00:00+00:00",
    )
    task = AgentBoardTask(
        id=11,
        project_id=project.id,
        title="修改接口",
        description="完成服务端校验",
        status=AgentBoardTaskStatus.RUNNING,
        assignee_type="agent",
        assignee_name="default",
        agent_config_id=None,
        session_id="task-session",
        solution_id="app-dev",
        biz_role_id="default",
        origin_session_id="parent-session",
        created_at="2026-01-01T00:00:00+00:00",
        updated_at="2026-01-01T00:00:00+00:00",
    )

    message = build_headless_message(project, task)

    assert project.workspace_path not in message
    assert "默认工作目录" in message
    assert "相对路径" in message


def test_task_notification_gives_parent_agent_complete_git_handoff(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    handoff = TaskWorkspace(
        mode="git_worktree",
        workspace_path="/root/.blade/worktrees/7/abc12345",
        serial_reason="",
        project_workspace_path="/root/projects/app",
        repo_root="/home/user/projects/app",
        worktree_root="/home/user/.blade/worktrees/7/abc12345",
        branch="blade/task/9-abc12345",
        target_branch="main",
        base_sha="base123",
        head_sha="head456",
        short_id="abc12345",
        repo_identity="/home/user/projects/app/.git",
        commit_count=2,
        diffstat=" 2 files changed, 8 insertions(+)",
        changes_already_applied=False,
    )
    task = AgentBoardTask(
        id=9,
        project_id=7,
        title="实现登录页",
        description="",
        status=AgentBoardTaskStatus.REVIEW,
        assignee_type="agent",
        assignee_name="开发智能体",
        agent_config_id=None,
        session_id="task-session",
        solution_id="app-dev",
        biz_role_id="default",
        origin_session_id="parent-session",
        created_at="2026-07-23T00:00:00+00:00",
        updated_at="2026-07-23T00:01:00+00:00",
        execution_json=handoff.to_json(),
    )
    monkeypatch.setattr(
        board_notify, "_extract_submit_summary", lambda _task: "登录页已完成"
    )

    message = board_notify.build_task_notification_message(task, {})

    assert "登录页已完成" in message
    assert "blade/task/9-abc12345" in message
    assert "目标分支：main" in message
    assert "起点提交：base123" in message
    assert "结果提交：head456" in message
    assert "新增提交数：2" in message
    assert "2 files changed" in message
    assert "修改已在主工作目录：否" in message
    assert "请自行检查提交并决定如何合并" in message


def test_task_notification_warns_when_target_branch_changed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    handoff = TaskWorkspace(
        mode="git_worktree",
        workspace_path="/root/.blade/worktrees/7/abc12345",
        serial_reason="",
        project_workspace_path="/root/projects/app",
        repo_root="/home/user/projects/app",
        worktree_root="/home/user/.blade/worktrees/7/abc12345",
        branch="blade/task/9-abc12345",
        target_branch="main",
        target_head_sha="target789",
        target_branch_changed=True,
        base_sha="base123",
        head_sha="head456",
        short_id="abc12345",
        repo_identity="/home/user/projects/app/.git",
        commit_count=1,
        diffstat=" 1 file changed, 4 insertions(+)",
        changes_already_applied=False,
    )
    task = AgentBoardTask(
        id=9,
        project_id=7,
        title="实现登录页",
        description="",
        status=AgentBoardTaskStatus.REVIEW,
        assignee_type="agent",
        assignee_name="开发智能体",
        agent_config_id=None,
        session_id="task-session",
        solution_id="app-dev",
        biz_role_id="default",
        origin_session_id="parent-session",
        created_at="2026-07-23T00:00:00+00:00",
        updated_at="2026-07-23T00:01:00+00:00",
        execution_json=handoff.to_json(),
    )
    monkeypatch.setattr(
        board_notify, "_extract_submit_summary", lambda _task: "登录页已完成"
    )

    message = board_notify.build_task_notification_message(task, {})

    assert "目标分支当前提交：target789" in message
    assert "目标分支在任务执行期间已发生变化" in message
    assert "修改已在主工作目录：否" not in message


def test_stopped_task_notification_does_not_claim_completion(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    task = AgentBoardTask(
        id=9,
        project_id=7,
        title="实现登录页",
        description="",
        status=AgentBoardTaskStatus.REVIEW,
        assignee_type="agent",
        assignee_name="开发智能体",
        agent_config_id=None,
        session_id="task-session",
        solution_id="app-dev",
        biz_role_id="default",
        origin_session_id="parent-session",
        created_at="2026-07-23T00:00:00+00:00",
        updated_at="2026-07-23T00:01:00+00:00",
    )
    monkeypatch.setattr(board_notify, "_extract_submit_summary", lambda _task: "")

    message = board_notify.build_task_notification_message(
        task,
        {},
        stopped=True,
    )

    assert "已停止执行" in message
    assert "可能保留了部分修改" in message
    assert "已完成执行" not in message


def test_stopped_task_notification_reports_retained_worktree(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = TaskWorkspace(
        mode="git_worktree",
        workspace_path="/root/.blade/worktrees/7/partial",
        serial_reason="",
        project_workspace_path="/root/projects/app",
        repo_root="/home/user/projects/app",
        worktree_root="/home/user/.blade/worktrees/7/partial",
        branch="blade/task/9-partial",
        target_branch="main",
        changes_already_applied=False,
    )
    task = AgentBoardTask(
        id=9,
        project_id=7,
        title="实现登录页",
        description="",
        status=AgentBoardTaskStatus.REVIEW,
        assignee_type="agent",
        assignee_name="开发智能体",
        agent_config_id=None,
        session_id="task-session",
        solution_id="app-dev",
        biz_role_id="default",
        origin_session_id="parent-session",
        created_at="2026-07-23T00:00:00+00:00",
        updated_at="2026-07-23T00:01:00+00:00",
        execution_json=workspace.to_json(),
    )
    monkeypatch.setattr(board_notify, "_extract_submit_summary", lambda _task: "")

    message = board_notify.build_task_notification_message(
        task,
        {},
        stopped=True,
    )

    assert "/home/user/.blade/worktrees/7/partial" in message
    assert "可能包含未提交的部分修改" in message
    assert "worktree 已由平台清理" not in message


def test_task_notification_uses_only_active_execution_generation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    task = AgentBoardTask(
        id=9,
        project_id=7,
        title="实现登录页",
        description="",
        status=AgentBoardTaskStatus.REVIEW,
        assignee_type="agent",
        assignee_name="开发智能体",
        agent_config_id=None,
        session_id="task-session",
        solution_id="app-dev",
        biz_role_id="default",
        origin_session_id="parent-session",
        created_at="2026-07-23T00:00:00+00:00",
        updated_at="2026-07-23T00:01:00+00:00",
        active_run_id=2,
    )
    active_events = [
        SimpleNamespace(
            kind="submit_result",
            payload_json='{"summary":"返工结果"}',
        ),
    ]

    def list_task_events(
        _project_id: int,
        _task_id: int,
        *,
        run_id: int,
    ) -> list[SimpleNamespace]:
        assert run_id == 2
        return active_events

    monkeypatch.setattr(
        board_notify,
        "get_agent_board_store",
        lambda: SimpleNamespace(list_task_events=list_task_events),
    )

    assert board_notify._task_was_stopped(task) is False
    assert board_notify._extract_submit_summary(task) == "返工结果"


def test_agent_created_project_copies_files_and_switches_same_session(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    threaded_calls: list[str] = []
    original_to_thread = asyncio.to_thread

    async def recording_to_thread(function, /, *args, **kwargs):  # noqa: ANN001, ANN002, ANN003
        threaded_calls.append(function.__name__)
        return await original_to_thread(function, *args, **kwargs)

    monkeypatch.setattr(agent_board_routes.asyncio, "to_thread", recording_to_thread)
    client = _client(tmp_path)
    headers = _auth()
    engine = get_engine()
    user_home = engine.session_manager.local_user_home("u1")
    source = user_home / "智能助手工作空间" / "s1"
    source.mkdir(parents=True)
    (source / "draft.md").write_text("draft", encoding="utf-8")
    (source / ".PB").mkdir()
    (source / ".PB" / "superuser.json").write_text("secret", encoding="utf-8")
    (source / "PB_DATA").mkdir()
    (source / "PB_DATA" / "data.db").write_text("private records", encoding="utf-8")
    (source / "pb_migrations").mkdir()
    (source / "pb_migrations" / "schema.js").write_text("// schema", encoding="utf-8")
    engine.session_manager.index.create(
        session_id="s1",
        intent="",
        user_id="u1",
        is_persistent=True,
        solution_id="app-dev",
        workspace_path="/root/智能助手工作空间/s1",
    )

    response = client.post(
        "/api/agent-board/projects/from-session",
        headers=headers,
        json={
            "session_id": "s1",
            "path": "/root/projects/readable-project",
            "name": "可读项目",
        },
    )

    assert response.status_code == 200, response.text
    project = response.json()
    assert project["name"] == "可读项目"
    assert project["workspace_path"] == "/root/projects/readable-project"
    saved = user_home / "projects" / "readable-project"
    assert (saved / "draft.md").exists()
    assert (saved / "pb_migrations" / "schema.js").exists()
    assert not (saved / ".PB").exists()
    assert not (saved / "PB_DATA").exists()
    assert project["files_copied"] == 2
    assert engine.session_manager.index.get("s1").workspace_path is None  # type: ignore[union-attr]
    assert (
        engine.session_manager.workspace_display_path("s1")
        == "/root/projects/readable-project"
    )
    assert any(
        entry["kind"] == "workspace_change"
        for entry in engine.session_manager.history_store("s1").entries()
    )
    assert "_copy_workspace_tree" in threaded_calls


def test_agent_created_project_rejects_same_local_path(
    tmp_path: Path,
) -> None:
    client = _client(tmp_path)
    headers = _auth()
    engine = get_engine()
    user_home = engine.session_manager.local_user_home("u1")
    source = user_home / "智能助手工作空间" / "s1"
    (source / ".pb").mkdir(parents=True)
    (source / ".pb" / "superuser.json").write_text(
        "secret",
        encoding="utf-8",
    )
    engine.session_manager.index.create(
        session_id="s1",
        intent="不可原地保存",
        user_id="u1",
        is_persistent=True,
        solution_id="app-dev",
        workspace_path="/root/智能助手工作空间/s1",
    )

    response = client.post(
        "/api/agent-board/projects/from-session",
        headers=headers,
        json={
            "session_id": "s1",
            "path": "/root/智能助手工作空间/s1",
        },
    )

    assert response.status_code == 422
    assert "不能原地保存" in response.text
    assert (source / ".pb" / "superuser.json").read_text(encoding="utf-8") == "secret"
    assert get_agent_board_store().get_by_session("s1") is None


def test_agent_created_project_uses_daemon_native_path(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _client(tmp_path)
    headers = _auth()
    engine = get_engine()
    source = r"C:\Users\ly\智能助手工作空间\s1"
    target = r"C:\Users\ly\projects\readable-project"
    engine.session_manager.index.create(
        session_id="s1",
        intent="可读项目",
        user_id="u1",
        is_persistent=True,
        solution_id="app-dev",
        workspace_path=source,
    )
    runtime = ProjectRuntime(
        runtime_type="daemon",
        home_path=r"C:\Users\ly",
        daemon_id="dmi-1",
        daemon_os="windows",
    )
    calls: list[tuple[str, dict[str, object]]] = []

    async def fake_daemon_request(
        _runtime: ProjectRuntime,
        method: str,
        params: dict[str, object],
        **_kwargs: object,
    ) -> object:
        calls.append((method, params))
        if method == "path_info":
            return {
                "exists": True,
                "is_dir": True,
                "canonical_path": r"C:\Users\ly\projects",
            }
        if method == "copy_directory":
            return {"files_copied": 2}
        if method == "remove_directory":
            return {"removed": True}
        raise AssertionError(method)

    monkeypatch.setattr(
        agent_board_routes,
        "session_runtime",
        lambda *_args: _async_runtime(runtime),
    )
    monkeypatch.setattr(agent_board_routes, "daemon_request", fake_daemon_request)

    response = client.post(
        "/api/agent-board/projects/from-session",
        headers=headers,
        json={"session_id": "s1", "path": target},
    )

    assert response.status_code == 200, response.text
    assert response.json()["workspace_path"] == target
    assert response.json()["files_copied"] == 2
    assert engine.session_manager.workspace_display_path("s1") == target
    assert calls == [
        ("path_info", {"path": r"C:\Users\ly\projects"}),
        (
            "copy_directory",
            {
                "source": source,
                "target": target,
                "ignore_names": [".pb", "pb_data"],
                "relocate_internal_links": True,
            },
        ),
        ("remove_directory", {"path": rf"{target}\.pb"}),
        ("remove_directory", {"path": rf"{target}\pb_data"}),
    ]
    project_id = int(response.json()["id"])
    binding = get_agent_board_store().get_runtime(project_id)
    assert binding is not None
    assert binding.runtime_type == "daemon"
    assert binding.daemon_id == "dmi-1"
    assert get_agent_board_store().remove_session(project_id, "s1")
    assert get_agent_board_store().get_runtime(project_id) == binding
    monkeypatch.setattr(
        runtime_binding_routes,
        "_daemon_runtime",
        lambda _user_id, _daemon_id: runtime,
    )
    assert asyncio.run(runtime_binding_routes.project_runtime(project_id, "u1")) is runtime


def test_agent_created_project_rejects_same_daemon_path(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _client(tmp_path)
    headers = _auth()
    engine = get_engine()
    source = r"C:\Users\ly\智能助手工作空间\s1"
    engine.session_manager.index.create(
        session_id="s1",
        intent="不可原地保存",
        user_id="u1",
        is_persistent=True,
        solution_id="app-dev",
        workspace_path=source,
    )
    runtime = ProjectRuntime(
        runtime_type="daemon",
        home_path=r"C:\Users\ly",
        daemon_id="dmi-1",
        daemon_os="windows",
    )

    async def unexpected_daemon_request(
        _runtime: ProjectRuntime,
        method: str,
        _params: dict[str, object],
        **_kwargs: object,
    ) -> object:
        raise AssertionError(f"不应调用 daemon：{method}")

    monkeypatch.setattr(
        agent_board_routes,
        "session_runtime",
        lambda *_args: _async_runtime(runtime),
    )
    monkeypatch.setattr(
        agent_board_routes,
        "daemon_request",
        unexpected_daemon_request,
    )

    response = client.post(
        "/api/agent-board/projects/from-session",
        headers=headers,
        json={"session_id": "s1", "path": source},
    )

    assert response.status_code == 422
    assert "不能原地保存" in response.text
    assert get_agent_board_store().get_by_session("s1") is None
    assert engine.session_manager.workspace_display_path("s1") == source


def test_agent_created_project_prunes_runtime_data_with_legacy_daemon_response(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _client(tmp_path)
    headers = _auth()
    engine = get_engine()
    source = r"C:\Users\ly\智能助手工作空间\s1"
    target = r"C:\Users\ly\projects\safe-project"
    engine.session_manager.index.create(
        session_id="s1",
        intent="安全项目",
        user_id="u1",
        is_persistent=True,
        solution_id="app-dev",
        workspace_path=source,
    )
    runtime = ProjectRuntime(
        runtime_type="daemon",
        home_path=r"C:\Users\ly",
        daemon_id="dmi-1",
        daemon_os="windows",
    )
    calls: list[tuple[str, dict[str, object]]] = []

    async def fake_daemon_request(
        _runtime: ProjectRuntime,
        method: str,
        params: dict[str, object],
        **_kwargs: object,
    ) -> object:
        calls.append((method, params))
        if method == "path_info":
            return {
                "exists": True,
                "is_dir": True,
                "canonical_path": r"C:\Users\ly\projects",
            }
        if method == "copy_directory":
            return {"files_copied": 4}
        if method == "remove_directory":
            return {"removed": True}
        raise AssertionError(method)

    monkeypatch.setattr(
        agent_board_routes,
        "session_runtime",
        lambda *_args: _async_runtime(runtime),
    )
    monkeypatch.setattr(agent_board_routes, "daemon_request", fake_daemon_request)

    response = client.post(
        "/api/agent-board/projects/from-session",
        headers=headers,
        json={"session_id": "s1", "path": target},
    )

    assert response.status_code == 200, response.text
    assert response.json()["workspace_path"] == target
    assert (
        "remove_directory",
        {"path": rf"{target}\.pb"},
    ) in calls
    assert (
        "remove_directory",
        {"path": rf"{target}\pb_data"},
    ) in calls


def test_daemon_project_creation_rejects_platform_state_symlink_parent(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _client(tmp_path)
    engine = get_engine()
    engine.session_manager.index.create(
        session_id="s1",
        intent="桌面草稿",
        user_id="u1",
        is_persistent=True,
        workspace_path=r"C:\Users\ly\drafts\s1",
    )
    runtime = ProjectRuntime(
        runtime_type="daemon",
        home_path=r"C:\Users\ly",
        daemon_id="dmi-1",
        daemon_os="windows",
    )

    async def fake_daemon_request(
        _runtime: ProjectRuntime,
        method: str,
        _params: dict[str, object],
        **_kwargs: object,
    ) -> object:
        assert method == "path_info"
        return {
            "exists": True,
            "is_dir": True,
            "canonical_path": r"C:\Users\ly\.blade",
        }

    monkeypatch.setattr(
        agent_board_routes,
        "session_runtime",
        lambda *_args: _async_runtime(runtime),
    )
    monkeypatch.setattr(agent_board_routes, "daemon_request", fake_daemon_request)

    response = client.post(
        "/api/agent-board/projects/from-session",
        headers=_auth(),
        json={"session_id": "s1", "path": r"C:\Users\ly\alias\new-app"},
    )

    assert response.status_code == 422
    assert "平台状态目录" in response.json()["detail"]


def test_project_creation_rejects_target_inside_current_workspace(
    tmp_path: Path,
) -> None:
    client = _client(tmp_path)
    headers = _auth()
    engine = get_engine()
    user_home = engine.session_manager.local_user_home("u1")
    user_home.mkdir(parents=True, exist_ok=True)
    (user_home / "draft.md").write_text("draft", encoding="utf-8")
    engine.session_manager.index.create(
        session_id="s1",
        intent="普通对话",
        user_id="u1",
        is_persistent=True,
        workspace_path="/root",
    )

    response = client.post(
        "/api/agent-board/projects/from-session",
        headers=headers,
        json={"session_id": "s1", "path": "/root/projects/new-app"},
    )

    assert response.status_code == 422
    assert "不能创建在当前工作目录内部" in response.json()["detail"]
    assert not (user_home / "projects" / "new-app").exists()


def test_project_creation_rejects_platform_state_directory(
    tmp_path: Path,
) -> None:
    client = _client(tmp_path)
    headers = _auth()
    engine = get_engine()
    source = engine.session_manager.local_user_home("u1") / "智能助手工作空间" / "s1"
    source.mkdir(parents=True)
    engine.session_manager.index.create(
        session_id="s1",
        intent="普通对话",
        user_id="u1",
        is_persistent=True,
    )

    response = client.post(
        "/api/agent-board/projects/from-session",
        headers=headers,
        json={"session_id": "s1", "path": "/root/.blade/not-a-project"},
    )

    assert response.status_code == 422
    assert "平台状态目录" in response.json()["detail"]
    assert not (
        engine.session_manager.local_user_home("u1") / ".blade" / "not-a-project"
    ).exists()


def test_project_creation_rejects_global_builtin_skills_directory(
    tmp_path: Path,
) -> None:
    client = _client(tmp_path)
    engine = get_engine()
    source = engine.session_manager.local_user_home("u1") / "智能助手工作空间" / "s1"
    source.mkdir(parents=True)
    engine.session_manager.index.create(
        session_id="s1",
        intent="普通对话",
        user_id="u1",
        is_persistent=True,
        workspace_path="/root/智能助手工作空间/s1",
    )

    response = client.post(
        "/api/agent-board/projects/from-session",
        headers=_auth(),
        json={"session_id": "s1", "path": "/root/.agents/skills/broken"},
    )

    assert response.status_code == 422
    assert "内置技能目录" in response.json()["detail"]
    assert get_agent_board_store().get_by_session("s1") is None


def test_daemon_project_rejects_platform_state_directory() -> None:
    runtime = ProjectRuntime(
        runtime_type="daemon",
        home_path=r"C:\Users\alice",
        daemon_id="desktop-a",
        daemon_os="windows",
    )

    with pytest.raises(HTTPException, match="平台状态目录"):
        agent_board_routes._reject_platform_state_workspace(
            runtime,
            r"C:\Users\alice\.blade\worktrees\task-a",
        )

    agent_board_routes._reject_platform_state_workspace(
        runtime,
        r"C:\Users\alice\.blade-projects\portal",
    )


@pytest.mark.asyncio
async def test_daemon_workspace_rejects_symlink_to_platform_state(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime = ProjectRuntime(
        runtime_type="daemon",
        home_path=r"C:\Users\alice",
        daemon_id="desktop-a",
        daemon_os="windows",
    )

    async def fake_daemon_request(*_args, **_kwargs):  # noqa: ANN002
        return {
            "exists": True,
            "is_dir": True,
            "canonical_path": r"C:\Users\alice\.blade",
        }

    monkeypatch.setattr(
        agent_board_routes,
        "daemon_request",
        fake_daemon_request,
    )

    with pytest.raises(HTTPException, match="平台状态目录"):
        await agent_board_routes._canonical_daemon_directory(
            runtime,
            r"C:\Users\alice\project-link",
        )


def test_same_native_path_on_two_daemons_creates_two_projects(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _client(tmp_path)
    headers = _auth()
    daemon_ids = iter(["desktop-a", "desktop-b"])

    async def next_runtime(_user_id: str) -> ProjectRuntime:
        return ProjectRuntime(
            runtime_type="daemon",
            home_path=r"C:\Users\alice",
            daemon_id=next(daemon_ids),
            daemon_os="windows",
        )

    async def fake_daemon_request(
        _runtime: ProjectRuntime,
        method: str,
        params: dict[str, object],
        **_kwargs: object,
    ) -> object:
        assert method == "path_info"
        return {
            "exists": True,
            "is_dir": True,
            "canonical_path": params["path"],
        }

    async def fake_bootstrap(*_args, **_kwargs):  # noqa: ANN002
        return "bootstrap-session"

    monkeypatch.setattr(
        agent_board_routes,
        "default_project_runtime",
        next_runtime,
    )
    monkeypatch.setattr(
        agent_board_routes,
        "daemon_request",
        fake_daemon_request,
    )
    monkeypatch.setattr(
        agent_board_routes,
        "_start_project_bootstrap",
        fake_bootstrap,
    )

    first = client.post(
        "/api/agent-board/projects/import-local",
        headers=headers,
        json={"workspace_path": r"C:\Users\alice\projects\portal"},
    )
    second = client.post(
        "/api/agent-board/projects/import-local",
        headers=headers,
        json={"workspace_path": r"C:\Users\alice\projects\portal"},
    )

    assert first.status_code == 200, first.text
    assert second.status_code == 200, second.text
    assert first.json()["id"] != second.json()["id"]


def test_same_runtime_workspace_cannot_create_two_projects(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _client(tmp_path)
    headers = _auth()
    engine = get_engine()
    project_dir = engine.session_manager.local_user_home("u1") / "projects" / "portal"
    project_dir.mkdir(parents=True)

    async def fake_bootstrap(*_args, **_kwargs):  # noqa: ANN002
        return "bootstrap-session"

    monkeypatch.setattr(
        agent_board_routes,
        "_start_project_bootstrap",
        fake_bootstrap,
    )
    payload = {"workspace_path": "/root/projects/portal"}

    first = client.post(
        "/api/agent-board/projects/import-local",
        headers=headers,
        json=payload,
    )
    duplicate = client.post(
        "/api/agent-board/projects/import-local",
        headers=headers,
        json=payload,
    )

    assert first.status_code == 200, first.text
    assert duplicate.status_code == 409
    assert duplicate.json()["detail"] == "这个文件夹已经是一个软件工厂项目"


@pytest.mark.usefixtures("offline_maintenance")
def test_user_can_explicitly_delete_only_the_default_session_workspace(
    tmp_path: Path,
) -> None:
    client = _client(tmp_path)
    headers = _auth()
    engine = get_engine()
    session_id = engine.create_session(
        "临时草稿",
        user_id="u1",
    )
    workspace = engine.session_manager.sandbox_workspace_for_session(session_id)
    (workspace / "draft.txt").write_text("draft", encoding="utf-8")
    detail = client.get(f"/api/sessions/{session_id}", headers=headers)

    assert detail.status_code == 200
    assert detail.json()[
        "workspace_path"
    ] == engine.session_manager.workspace_display_path(session_id)

    response = client.delete(
        f"/api/sessions/{session_id}?delete_workspace=true",
        headers=headers,
    )

    assert response.status_code == 200, response.text
    assert response.json() == {"deleted": True, "workspace_deleted": True}
    assert not workspace.exists()


@pytest.mark.usefixtures("offline_maintenance")
@pytest.mark.parametrize("failure_point", ["fence", "workspace"])
def test_daemon_workspace_delete_failure_keeps_user_files(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    failure_point: str,
) -> None:
    client = _client(tmp_path)
    headers = _auth()
    engine = get_engine()
    session_id = engine.create_session("桌面草稿", user_id="u1")
    native_workspace = "/Users/alice/智能助手工作空间/desktop-session"
    engine.session_manager.index.update_workspace_path(
        session_id,
        native_workspace,
    )
    get_session_runtime_index().bind(
        session_id=session_id,
        runtime_type="daemon",
        daemon_id="desktop-a",
        blade_home=native_workspace,
    )

    class OfflineRegistry:
        @staticmethod
        async def send_request(*_args, **_kwargs):  # noqa: ANN002
            raise ConnectionError("offline")

    monkeypatch.setattr(
        session_routes,
        "get_daemon_registry",
        lambda: OfflineRegistry(),
    )
    if failure_point == "workspace":
        async def acknowledged(*_args, **_kwargs):
            return {"ok": True, "result": {}}
        engine._daemon_registry = SimpleNamespace(send_request=acknowledged)

    response = client.delete(
        f"/api/sessions/{session_id}?delete_workspace=true",
        headers=headers,
    )

    if failure_point == "fence":
        assert response.status_code == 503
        assert "未完成删除" in response.json()["detail"]
        assert engine.get_session(session_id) is not None
        assert get_session_runtime_index().get(session_id) is not None
    else:
        assert response.status_code == 502
        assert "会话已删除" in response.json()["detail"]
        assert engine.get_session(session_id) is None
        assert get_session_runtime_index().get(session_id) is None


def test_daemon_workspace_is_not_deleted_when_session_cleanup_fails(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _client(tmp_path)
    headers = _auth()
    engine = get_engine()
    session_id = engine.create_session("桌面草稿", user_id="u1")
    native_workspace = "/Users/alice/智能助手工作空间/desktop-session"
    engine.session_manager.index.update_workspace_path(
        session_id,
        native_workspace,
    )
    get_session_runtime_index().bind(
        session_id=session_id,
        runtime_type="daemon",
        daemon_id="desktop-a",
        blade_home=native_workspace,
    )
    daemon_calls: list[str] = []

    class Registry:
        @staticmethod
        async def send_request(
            _daemon_id: str,
            method: str,
            _params: dict[str, object],
            **_kwargs: object,
        ) -> dict[str, object]:
            daemon_calls.append(method)
            return {"ok": True}

    async def fail_delete(_session_id: str) -> bool:
        raise RuntimeError("session cleanup failed")

    monkeypatch.setattr(session_routes, "get_daemon_registry", lambda: Registry())
    monkeypatch.setattr(engine, "delete_session_async", fail_delete)

    with pytest.raises(RuntimeError, match="session cleanup failed"):
        client.delete(
            f"/api/sessions/{session_id}?delete_workspace=true",
            headers=headers,
        )

    assert daemon_calls == []


def test_default_session_workspace_symlink_is_not_followed_on_delete(
    tmp_path: Path,
) -> None:
    client = _client(tmp_path)
    headers = _auth()
    engine = get_engine()
    session_id = engine.create_session("临时草稿", user_id="u1")
    workspace = engine.session_manager.sandbox_workspace_for_session(session_id)
    target = tmp_path / "must-keep"
    target.mkdir()
    sentinel = target / "keep.txt"
    sentinel.write_text("keep", encoding="utf-8")
    shutil.rmtree(workspace)
    workspace.symlink_to(target, target_is_directory=True)

    response = client.delete(
        f"/api/sessions/{session_id}?delete_workspace=true",
        headers=headers,
    )

    assert response.status_code == 409
    assert sentinel.exists()
    assert workspace.is_symlink()
    assert engine.get_session(session_id) is not None


def test_daemon_workspace_is_not_checked_on_server_filesystem(tmp_path: Path) -> None:
    engine = object.__new__(Engine)
    engine._session_runtime_index = SimpleNamespace(
        get=lambda _session_id: SimpleNamespace(
            runtime_type="daemon",
            daemon_id="desktop-a",
        )
    )
    engine._daemon_registry = SimpleNamespace(
        get=lambda _daemon_id: SimpleNamespace(user_home="/Users/alice")
    )
    engine._session_manager = SimpleNamespace(
        sandbox_workspace_for_session=lambda _session_id: tmp_path / "remote-only",
        workspace_display_path=lambda _session_id: "/Users/alice/project",
    )

    context = engine._workspace_context_for_session("daemon-session")

    assert context.validate_host_path is False
    assert context.tool_cwd == "/Users/alice/project"
    assert context.lease_binding == "daemon:desktop-a"
    assert context.path_namespace == "native"
    assert context.runtime_home == "/Users/alice"


def test_sandbox_workspace_context_uses_container_visible_path(tmp_path: Path) -> None:
    _client(tmp_path)
    engine = get_engine()
    session_id = engine.create_session("沙盒草稿", user_id="u1")

    context = engine._workspace_context_for_session(session_id)

    assert context.host_path == engine.session_manager.sandbox_workspace_for_session(
        session_id
    )
    assert context.tool_cwd == engine.session_manager.workspace_display_path(session_id)
    assert context.tool_cwd.startswith("/root/")
    assert str(context.host_path) not in context.tool_cwd
    assert context.lease_binding == "sandbox"
    assert context.path_namespace == "sandbox"


def test_windows_daemon_workspace_uses_stable_server_identity(tmp_path: Path) -> None:
    _client(tmp_path)
    engine = get_engine()
    native_workspace = r"C:\Users\alice\projects\portal"
    session_ids = ["daemon-session-a", "daemon-session-b"]
    for session_id in session_ids:
        engine.session_manager.index.create(
            session_id=session_id,
            intent="桌面项目",
            user_id="u1",
            is_persistent=True,
            workspace_path=native_workspace,
        )
        get_session_runtime_index().bind(
            session_id=session_id,
            runtime_type="daemon",
            daemon_id="desktop-a",
            blade_home=native_workspace,
        )

    first = engine.session_manager.sandbox_workspace_for_session(session_ids[0])
    second = engine.session_manager.sandbox_workspace_for_session(session_ids[1])

    assert first == second
    assert first.parent == engine.session_manager.workspace / ".daemon-workspaces"
    assert "C:" not in str(first)
    assert (
        engine.session_manager.workspace_display_path(session_ids[0])
        == native_workspace
    )


@pytest.mark.parametrize(
    ("daemon_os", "project_path", "requested_path"),
    [
        ("linux", "/home/user/project", "../secret.txt"),
        ("windows", r"C:\Users\user\project", r"..\secret.txt"),
    ],
)
def test_daemon_project_file_path_rejects_parent_traversal(
    daemon_os: str,
    project_path: str,
    requested_path: str,
) -> None:
    runtime = ProjectRuntime(
        runtime_type="daemon",
        home_path=str(Path(project_path).parent),
        daemon_id="desktop-a",
        daemon_os=daemon_os,
    )

    with pytest.raises(HTTPException, match="路径越界"):
        agent_board_git_routes._remote_path(
            runtime,
            project_path,
            requested_path,
        )


@pytest.mark.asyncio
async def test_local_git_diff_rejects_parent_traversal_before_git(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project_root = tmp_path / "project"
    project_root.mkdir()
    sibling = tmp_path / "secret.txt"
    sibling.write_text("private", encoding="utf-8")
    runtime = ProjectRuntime(
        runtime_type="sandbox",
        home_path=str(tmp_path),
    )
    monkeypatch.setattr(
        agent_board_git_routes,
        "_daemon_project",
        lambda *_args: _async_project_runtime(
            SimpleNamespace(workspace_path=str(project_root)), runtime
        ),
    )
    monkeypatch.setattr(
        agent_board_git_routes,
        "_resolve_project_root",
        lambda *_args: (SimpleNamespace(), tmp_path, project_root),
    )
    monkeypatch.setattr(
        agent_board_routes,
        "_resolve_project_root",
        lambda *_args: (SimpleNamespace(), tmp_path, project_root),
    )

    async def fake_is_git_worktree(_root: Path) -> bool:
        return True

    async def fail_git(*_args, **_kwargs):  # noqa: ANN002
        raise AssertionError("path validation must happen before Git")

    monkeypatch.setattr(
        agent_board_git_routes,
        "_is_git_worktree",
        fake_is_git_worktree,
    )
    monkeypatch.setattr(agent_board_git_routes, "_run_git", fail_git)

    with pytest.raises(HTTPException, match="路径越界"):
        await agent_board_git_routes.get_project_git_diff(
            7,
            path="../secret.txt",
            user_id="u1",
        )


@pytest.mark.asyncio
async def test_daemon_git_status_ignores_missing_origin_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project = SimpleNamespace(workspace_path="/home/alice/projects/portal")
    runtime = ProjectRuntime(
        runtime_type="daemon",
        home_path="/home/alice",
        daemon_id="desktop-a",
        daemon_os="linux",
    )
    replies = iter(
        [
            (0, "true"),
            (0, "main"),
            (2, "error: No such remote 'origin'"),
            (0, "packages/portal/"),
            (0, " M packages/portal/app.txt"),
            # --relative 让 numstat 的路径与 status 剥掉 prefix 后一致
            (0, "3\t1\tapp.txt\x00"),
        ]
    )

    monkeypatch.setattr(
        agent_board_git_routes,
        "_daemon_project",
        lambda *_args: _async_project_runtime(project, runtime),
    )

    calls: list[tuple[object, ...]] = []

    async def fake_daemon_git(*args, **_kwargs):  # noqa: ANN002
        calls.append(args)
        return next(replies)

    monkeypatch.setattr(agent_board_git_routes, "_daemon_git", fake_daemon_git)

    status = await agent_board_git_routes.get_project_git_status(7, "u1")

    assert status["is_git"] is True
    assert status["has_project_repo"] is False
    assert status["project_repo"] == ""
    assert status["remote_url"] == ""
    assert [change["path"] for change in status["changes"]] == ["app.txt"]
    assert status["changes"][0]["additions"] == 3
    assert status["changes"][0]["deletions"] == 1
    status_call = next(args for args in calls if "status" in args)
    assert "--untracked-files=all" in status_call


@pytest.mark.asyncio
async def test_daemon_git_status_redacts_remote_credentials(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project = SimpleNamespace(workspace_path="/home/alice/projects/portal")
    runtime = ProjectRuntime(
        runtime_type="daemon",
        home_path="/home/alice",
        daemon_id="desktop-a",
        daemon_os="linux",
    )
    replies = iter(
        [
            (0, "true"),
            (0, "main"),
            (0, "https://alice:secret@example.com/org/portal.git?token=hidden"),
            (0, ""),
            (0, ""),
        ]
    )
    monkeypatch.setattr(
        agent_board_git_routes,
        "_daemon_project",
        lambda *_args: _async_project_runtime(project, runtime),
    )

    async def fake_daemon_git(*_args, **_kwargs):  # noqa: ANN002
        return next(replies)

    monkeypatch.setattr(agent_board_git_routes, "_daemon_git", fake_daemon_git)

    status = await agent_board_git_routes.get_project_git_status(7, "u1")

    assert status["has_project_repo"] is True
    assert status["project_repo"] == "https://example.com/org/portal.git"
    assert status["remote_url"] == "https://example.com/org/portal.git"
    assert "secret" not in str(status)
    assert "hidden" not in str(status)


@pytest.mark.asyncio
async def test_local_git_status_redacts_remote_credentials(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project_root = tmp_path / "project"
    project_root.mkdir()
    _git(project_root, "init")
    _git(
        project_root,
        "remote",
        "add",
        "origin",
        "https://alice:secret@example.com/org/portal.git?token=hidden",
    )
    project = SimpleNamespace(workspace_path="/root/project")
    runtime = ProjectRuntime(
        runtime_type="sandbox",
        home_path="/root",
        host_home=tmp_path,
    )
    monkeypatch.setattr(
        agent_board_git_routes,
        "_daemon_project",
        lambda *_args: _async_project_runtime(project, runtime),
    )
    monkeypatch.setattr(
        agent_board_git_routes,
        "_resolve_project_root",
        lambda *_args: (project, tmp_path, project_root),
    )

    status = await agent_board_git_routes.get_project_git_status(7, "u1")

    assert status["has_project_repo"] is True
    assert status["project_repo"] == "https://example.com/org/portal.git"
    assert status["remote_url"] == "https://example.com/org/portal.git"
    assert "secret" not in str(status)
    assert "hidden" not in str(status)


@pytest.mark.asyncio
async def test_daemon_raw_file_uses_utf8_content_disposition(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from blade_agent.server.routes import _session_daemon_files

    project = SimpleNamespace(workspace_path="/home/alice/projects/portal")
    runtime = ProjectRuntime(
        runtime_type="daemon",
        home_path="/home/alice",
        daemon_id="desktop-a",
        daemon_os="linux",
    )
    monkeypatch.setattr(
        agent_board_git_routes,
        "_daemon_project",
        lambda *_args: _async_project_runtime(project, runtime),
    )

    async def fake_daemon_request(
        _runtime: ProjectRuntime,
        method: str,
        _params: dict[str, object],
        **_kwargs: object,
    ) -> dict[str, object]:
        if method == "path_info":
            return {"exists": True, "is_dir": False, "size": 3}
        return {"content_base64": "cGRm"}

    monkeypatch.setattr(
        _session_daemon_files,
        "daemon_request",
        fake_daemon_request,
    )

    response = await agent_board_git_routes.read_project_file_raw(
        7,
        "资料/报价单.pdf",
        "u1",
    )

    assert response.body == b"pdf"
    assert response.headers["content-disposition"] == (
        "attachment; filename*=utf-8''%E6%8A%A5%E4%BB%B7%E5%8D%95.pdf"
    )


@pytest.mark.asyncio
async def test_daemon_project_file_rejects_oversized_rpc_read(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from blade_agent.server.routes import _session_daemon_files

    project = SimpleNamespace(workspace_path="/home/alice/projects/portal")
    runtime = ProjectRuntime(
        runtime_type="daemon",
        home_path="/home/alice",
        daemon_id="desktop-a",
        daemon_os="linux",
    )
    methods: list[str] = []
    monkeypatch.setattr(
        agent_board_git_routes,
        "_daemon_project",
        lambda *_args: _async_project_runtime(project, runtime),
    )
    monkeypatch.setattr(_session_daemon_files, "MAX_DAEMON_RPC_FILE_SIZE", 4)

    async def fake_daemon_request(
        _runtime: ProjectRuntime,
        method: str,
        _params: dict[str, object],
        **_kwargs: object,
    ) -> dict[str, object]:
        methods.append(method)
        if method == "path_info":
            return {"exists": True, "is_dir": False, "size": 5}
        raise AssertionError("oversized file must not be read")

    monkeypatch.setattr(
        _session_daemon_files,
        "daemon_request",
        fake_daemon_request,
    )

    with pytest.raises(HTTPException) as exc_info:
        await agent_board_git_routes.read_project_file_raw(
            7,
            "large.bin",
            "u1",
        )

    assert exc_info.value.status_code == 413
    assert methods == ["path_info"]


def test_local_and_git_import_create_project_with_first_session(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _client(tmp_path)
    headers = _auth()
    engine = get_engine()
    store = get_agent_board_store()
    user_home = engine.session_manager.local_user_home("u1")

    sequence = 0
    bootstrap_calls: list[dict[str, object]] = []

    async def fake_bootstrap(project, user_id, **kwargs):  # noqa: ANN001
        nonlocal sequence
        sequence += 1
        bootstrap_calls.append(kwargs)
        session_id = f"import-session-{sequence}"
        engine.session_manager.index.create(
            session_id=session_id,
            intent=project.name,
            user_id=user_id,
            is_persistent=True,
            solution_id="app-dev",
        )
        store.add_session(
            project.id,
            session_id,
            "conversation",
            project.name,
            "app-dev",
            "default",
        )
        return session_id

    monkeypatch.setattr(agent_board_routes, "_start_project_bootstrap", fake_bootstrap)

    local = user_home / "projects" / "existing"
    local.mkdir(parents=True)
    local_response = client.post(
        "/api/agent-board/projects/import-local",
        headers=headers,
        json={
            "workspace_path": "/root/projects/existing",
            "name": "客户端导入名",
        },
    )
    assert local_response.status_code == 200, local_response.text
    assert local_response.json()["name"] == ""
    assert local_response.json()["initialization_session_id"] == "import-session-1"
    assert local_response.json()["workspace_path"] == "/root/projects/existing"
    assert bootstrap_calls[0]["origin"] == ProjectBootstrapOrigin.LOCAL
    assert bootstrap_calls[0]["git_url"] == ""

    source = tmp_path / "source-repo"
    source.mkdir()
    _git(source, "init")
    _git(source, "config", "user.email", "test@example.com")
    _git(source, "config", "user.name", "Test")
    (source / "README.md").write_text("hello", encoding="utf-8")
    _git(source, "add", "README.md")
    _git(source, "commit", "-m", "init")
    git_parent = user_home / "imports"
    git_parent.mkdir()
    original_run_git = agent_board_routes._run_git
    clone_urls: list[str] = []

    async def capture_clone_url(project_root, *args, **kwargs):  # noqa: ANN001
        if args[:2] == ("clone", "--") and args[2].startswith("git@github.com:"):
            clone_urls.append(args[2])
            (project_root / ".git").mkdir()
            (project_root / "README.md").write_text("public", encoding="utf-8")
            return 0, "", ""
        return await original_run_git(project_root, *args, **kwargs)

    monkeypatch.setattr(agent_board_routes, "_run_git", capture_clone_url)
    git_response = client.post(
        "/api/agent-board/projects/import-git",
        headers=headers,
        json={
            "repo_url": str(source),
            "parent_path": "/root/imports",
            "name": "客户端 Git 名",
        },
    )
    assert git_response.status_code == 200, git_response.text
    assert git_response.json()["name"] == ""
    assert git_response.json()["initialization_session_id"] == "import-session-2"
    assert git_response.json()["workspace_path"] == "/root/imports/source-repo"
    assert (git_parent / "source-repo" / ".git").is_dir()
    assert bootstrap_calls[1]["origin"] == ProjectBootstrapOrigin.GIT
    assert bootstrap_calls[1]["git_url"] == str(source)

    ssh_parent = user_home / "ssh-imports"
    ssh_parent.mkdir()
    ssh_url = "git@github.com:blade-hq/public-skills.git"
    ssh_response = client.post(
        "/api/agent-board/projects/import-git",
        headers=headers,
        json={"repo_url": ssh_url, "parent_path": "/root/ssh-imports"},
    )
    assert ssh_response.status_code == 200, ssh_response.text
    assert ssh_response.json()["workspace_path"] == "/root/ssh-imports/public-skills"
    assert clone_urls == [ssh_url]
    assert bootstrap_calls[2]["git_url"] == ssh_url


def test_orphan_task_cleanup_keeps_legacy_session_worktrees(tmp_path: Path) -> None:
    """历史版本的前台会话工作区（sessions/）可能有未合并修改，绝不能当孤儿删掉。"""
    from blade_agent.host.agent_board.task_workspace import (
        cleanup_orphan_task_worktrees,
    )

    user_home = tmp_path / "home"
    project = user_home / "app"
    project.mkdir(parents=True)
    _git(project, "init")
    _git(project, "config", "user.email", "test@example.com")
    _git(project, "config", "user.name", "Test")
    (project / "app.txt").write_text("one", encoding="utf-8")
    _git(project, "add", ".")
    _git(project, "commit", "-m", "initial")

    worktree = user_home / ".blade" / "worktrees" / "11" / "sessions" / "abcd1234"
    worktree.parent.mkdir(parents=True)
    _git(project, "worktree", "add", "-b", "blade/session/legacy", str(worktree))
    (worktree / "draft.txt").write_text("work in progress", encoding="utf-8")

    cleaned = cleanup_orphan_task_worktrees(
        user_home=user_home,
        project_id=11,
        known_worktree_roots=set(),
    )

    assert cleaned == 0
    assert (worktree / "draft.txt").read_text(encoding="utf-8") == "work in progress"


@pytest.mark.asyncio
async def test_project_subdirectory_refuses_branch_checkout(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """项目只是大仓库里的一个文件夹时不许切分支。

    checkout 是仓库级操作，会连带换掉同仓库其他项目的文件，而调用方只知道自己
    这一个项目。commit-push 对同一条边界已有 409 守卫，这里保持一致。
    """
    repository = tmp_path / "repository"
    project_root = repository / "packages" / "portal"
    project_root.mkdir(parents=True)
    _git(repository, "init")
    _git(repository, "config", "user.email", "test@example.com")
    _git(repository, "config", "user.name", "Test")
    (project_root / "a.txt").write_text("one", encoding="utf-8")
    sibling = repository / "packages" / "sibling"
    sibling.mkdir(parents=True)
    (sibling / "b.txt").write_text("sibling", encoding="utf-8")
    _git(repository, "add", "-A")
    _git(repository, "commit", "-m", "init")
    _git(repository, "branch", "feature")

    project = SimpleNamespace(workspace_path=str(project_root))
    runtime = ProjectRuntime(
        runtime_type="sandbox", home_path="/root", host_home=tmp_path
    )
    monkeypatch.setattr(
        agent_board_git_routes,
        "_daemon_project",
        lambda *_args: _async_project_runtime(project, runtime),
    )
    monkeypatch.setattr(
        agent_board_git_routes,
        "_resolve_project_root",
        lambda *_args: (project, tmp_path, project_root),
    )
    # checkout 先过「有没有智能体在跑」守卫；这里桩掉两个信号源，
    # 不依赖同文件其他测试碰巧初始化过的全局 store（分片单跑时没有）
    monkeypatch.setattr(
        agent_board_git_routes,
        "get_agent_board_store",
        lambda: SimpleNamespace(
            list_tasks=lambda _pid: [], list_sessions=lambda _pid: []
        ),
    )
    monkeypatch.setattr(
        agent_board_git_routes,
        "get_engine",
        lambda: SimpleNamespace(chat_orchestrator=SimpleNamespace(running_tasks={})),
    )

    with pytest.raises(HTTPException) as excinfo:
        await agent_board_git_routes.checkout_project_branch(
            7,
            agent_board_git_routes.CheckoutBranchRequest(branch="feature"),
            user_id="u1",
        )

    assert excinfo.value.status_code == 409
    assert _git(repository, "branch", "--show-current") != "feature"
