from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, call

import pytest

from blade_agent.core.protocols.execution import ExecuteResult
from blade_agent.host.sandbox.daemon_provider import DaemonSandboxProvider
from blade_agent.host.solutions.init_runner import run as run_solution_init
from blade_agent.server.routes import _daemon_session_assets
from blade_agent.server.routes import _agent_board_runtime_binding as binding_routes
from blade_agent.server.routes._agent_board_runtime_binding import ProjectRuntime


@pytest.mark.asyncio
async def test_materialize_daemon_session_assets_before_deferred_init(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    skill_root = tmp_path / "runtime" / "skills"
    skill_file = skill_root / "agent_board" / "SKILL.md"
    skill_file.parent.mkdir(parents=True)
    skill_file.write_text("看板技能", encoding="utf-8")
    solution_root = tmp_path / "solution"
    setup_dir = solution_root / "roles" / "default"
    init_script = setup_dir / "init" / "run.sh"
    init_script.parent.mkdir(parents=True)
    init_script.write_text("#!/bin/sh\n", encoding="utf-8")
    solution = SimpleNamespace(
        source_dir=solution_root,
        role=lambda _role_id: SimpleNamespace(setup_dir=setup_dir),
    )
    initialized: list[str] = []
    engine = SimpleNamespace(
        session_manager=SimpleNamespace(
            sandbox_skill_root=lambda _session_id: skill_root,
            workspace_display_path=lambda _session_id: (
                r"C:\Users\alice\projects\portal"
            ),
            index=SimpleNamespace(
                get=lambda _session_id: SimpleNamespace(biz_role_id="default")
            ),
        ),
        get_session_solution=lambda _session_id: solution,
        run_deferred_solution_init=lambda session_id: _record_async(
            initialized,
            session_id,
        ),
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
            return {"exists": False}
        return {"ok": True}

    monkeypatch.setattr(
        _daemon_session_assets,
        "daemon_request",
        fake_daemon_request,
    )
    runtime = ProjectRuntime(
        runtime_session_id="session-1", runtime_generation=1,
        runtime_type="daemon",
        home_path=r"C:\Users\alice",
        daemon_id="desktop-a",
        daemon_os="windows",
    )

    await _daemon_session_assets.materialize_daemon_session_assets(
        engine,
        "session-1",
        runtime,
    )

    written_paths = [
        str(params["path"])
        for method, params in calls
        if method == "write_file"
    ]
    assert (
        r"C:\Users\alice\.blade\runtime\session-1\skills"
        r"\agent_board\SKILL.md"
    ) in written_paths
    assert (
        r"C:\Users\alice\.blade\runtime\session-1\solution"
        r"\roles\default\init\run.sh"
    ) in written_paths
    assert not any(
        path.startswith(r"C:\Users\alice\projects\portal\.agent")
        for path in written_paths
    )
    assert initialized == ["session-1"]


@pytest.mark.asyncio
async def test_materialize_daemon_session_upgrades_before_copying_skills(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    skill_root = tmp_path / "runtime" / "skills"
    skill_file = skill_root / "builtin" / "demo" / "SKILL.md"
    skill_file.parent.mkdir(parents=True)
    skill_file.write_text("old", encoding="utf-8")
    events: list[str] = []

    def get_session_solution(_session_id: str):
        events.append("upgrade")
        skill_file.write_text("current", encoding="utf-8")
        return None

    engine = SimpleNamespace(
        session_manager=SimpleNamespace(
            sandbox_skill_root=lambda _session_id: skill_root,
        ),
        get_session_solution=get_session_solution,
        run_deferred_solution_init=lambda session_id: _record_async(events, session_id),
    )

    async def fake_daemon_request(
        _runtime: ProjectRuntime,
        method: str,
        params: dict[str, object],
        **_kwargs: object,
    ) -> object:
        if method == "path_info":
            return {"exists": False}
        if method == "write_file":
            import base64

            events.append(base64.b64decode(str(params["content_base64"])).decode())
        return {"ok": True}

    monkeypatch.setattr(_daemon_session_assets, "daemon_request", fake_daemon_request)
    runtime = ProjectRuntime(
        runtime_session_id="session-1", runtime_generation=1,
        runtime_type="daemon",
        home_path="/Users/alice",
        daemon_id="desktop-a",
        daemon_os="darwin",
    )

    await _daemon_session_assets.materialize_daemon_session_assets(
        engine, "session-1", runtime
    )

    assert events[:2] == ["upgrade", "current"]


async def _record_async(items: list[str], value: str) -> None:
    items.append(value)


def test_daemon_provider_maps_session_runtime_assets_to_native_home() -> None:
    provider = DaemonSandboxProvider(
        daemon_registry=SimpleNamespace(),
        daemon_id="desktop-a",
        workspace_path=r"C:\Users\alice\projects\portal",
        session_id="session-1",
        user_home=r"C:\Users\alice",
    )

    assert provider.runtime_state_path(Path("skills/agent_board/SKILL.md")) == (
        r"C:\Users\alice\.blade\runtime\session-1"
        r"\skills\agent_board\SKILL.md"
    )


@pytest.mark.asyncio
async def test_daemon_provider_removes_only_session_runtime_state() -> None:
    registry = SimpleNamespace(
        send_request=AsyncMock(return_value={"ok": True, "result": {}})
    )
    provider = DaemonSandboxProvider(
        daemon_registry=registry,
        daemon_id="desktop-a",
        workspace_path=r"C:\Users\alice\projects\portal",
        session_id="session-1",
        user_home=r"C:\Users\alice",
    )

    await provider.remove_runtime_state()

    registry.send_request.assert_has_awaits([
        call("desktop-a", "session_runtime_fence", {
            "runtime_session_id": "session-1", "runtime_generation": 1, "action": "open",
        }, timeout=35),
        call("desktop-a", "remove_directory", {
            "path": r"C:\Users\alice\.blade\runtime\session-1",
            "runtime_session_id": "session-1", "runtime_generation": 1,
        }, timeout=30),
    ])


@pytest.mark.asyncio
async def test_deferred_solution_init_uses_pre_staged_daemon_assets(
    tmp_path: Path,
) -> None:
    solution_dir = tmp_path / "solution"
    init_script = solution_dir / "init" / "run.sh"
    init_script.parent.mkdir(parents=True)
    init_script.write_text("#!/bin/sh\n", encoding="utf-8")
    workspace = tmp_path / "server-shadow"
    commands: list[tuple[str, str]] = []

    class Runner:
        async def run_command(
            self,
            command: str,
            *,
            cwd: str,
            timeout: float,
            env=None,
        ) -> ExecuteResult:
            del timeout, env
            commands.append((command, cwd))
            return ExecuteResult(output="", exit_code=0)

    await run_solution_init(
        init_script=init_script,
        workspace_dir=workspace,
        solution_dir=solution_dir,
        staged_solution_dir=tmp_path / "runtime" / "solution",
        staged_solution_runtime_dir=(
            r"C:\Users\alice\.blade\runtime\session-1\solution"
        ),
        command_runner=Runner(),
        cwd=r"C:\Users\alice\projects\portal",
        stage_solution=False,
    )

    assert not (workspace / ".agent").exists()
    assert commands == [
        (
            "bash C:/Users/alice/.blade/runtime/session-1/solution/init/run.sh",
            r"C:\Users\alice\projects\portal",
        )
    ]


@pytest.mark.asyncio
async def test_sync_directory_raises_domain_error_on_oversized(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    source = tmp_path / "src"
    source.mkdir()
    (source / "big.bin").write_bytes(b"x" * 10)
    monkeypatch.setattr(
        _daemon_session_assets, "daemon_rpc_file_size_limit", lambda: 1
    )

    async def fake_daemon_request(_runtime, method, params, **_kwargs):
        return {"exists": False}

    monkeypatch.setattr(
        _daemon_session_assets, "daemon_request", fake_daemon_request
    )
    runtime = ProjectRuntime(
        runtime_session_id="session-1", runtime_generation=1,
        runtime_type="daemon", home_path="/home/a", daemon_id="d1"
    )
    with pytest.raises(_daemon_session_assets.DaemonAssetTooLargeError):
        await _daemon_session_assets._sync_directory(runtime, source, "/home/a/t")


@pytest.mark.asyncio
async def test_materialize_maps_oversized_to_413(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from fastapi import HTTPException

    skill_root = tmp_path / "runtime" / "skills"
    (skill_root / "s").mkdir(parents=True)
    (skill_root / "s" / "big.bin").write_bytes(b"x" * 10)
    engine = SimpleNamespace(
        session_manager=SimpleNamespace(
            sandbox_skill_root=lambda _sid: skill_root,
        ),
        get_session_solution=lambda _sid: None,
    )
    monkeypatch.setattr(
        _daemon_session_assets, "daemon_rpc_file_size_limit", lambda: 1
    )

    async def fake_daemon_request(_runtime, method, params, **_kwargs):
        return {"exists": False}

    monkeypatch.setattr(
        _daemon_session_assets, "daemon_request", fake_daemon_request
    )
    runtime = ProjectRuntime(
        runtime_session_id="session-1", runtime_generation=1,
        runtime_type="daemon", home_path="/home/a", daemon_id="d1"
    )
    with pytest.raises(HTTPException) as exc_info:
        await _daemon_session_assets.materialize_daemon_session_assets(
            engine, "session-1", runtime
        )
    assert exc_info.value.status_code == 413


@pytest.mark.asyncio
async def test_new_plugin_copy_preserves_existing_user_file_and_execution_bits(tmp_path, monkeypatch):
    import base64

    source = tmp_path / "skills"
    source.mkdir()
    (source / "existing.txt").write_text("original")
    (source / "tool").write_text("#!/bin/sh\n")
    (source / "tool").chmod(0o755)
    remote = {"/runtime/skills/existing.txt": "user edit"}
    modes = {}

    async def request(_runtime, method, params, **_kwargs):
        assert method != "remove_directory"
        if method == "write_file":
            path = params["path"]
            if params.get("exclusive") and path in remote:
                return {"written": False}
            remote[path] = base64.b64decode(params["content_base64"]).decode()
            modes[path] = params["mode"]
        return {}

    monkeypatch.setattr(_daemon_session_assets, "daemon_request", request)
    runtime = ProjectRuntime(runtime_type="daemon", home_path="/runtime", daemon_id="desktop")
    await _daemon_session_assets._sync_directory(runtime, source, "/runtime/skills")
    assert remote["/runtime/skills/existing.txt"] == "user edit"
    assert remote["/runtime/skills/tool"] == "#!/bin/sh\n"
    assert modes["/runtime/skills/tool"] == 0o111


@pytest.mark.asyncio
async def test_preparation_keeps_captured_epoch_when_a_new_operation_reopens(monkeypatch):
    from fastapi import HTTPException

    binding = SimpleNamespace(daemon_id="desktop", runtime_generation=1)
    generation = 0
    writes = []

    async def request(_daemon, method, params, **_kwargs):
        nonlocal generation
        if method == "session_runtime_fence":
            generation = params["runtime_generation"]
            return {"ok": True, "result": {}}
        if params["runtime_generation"] != generation:
            return {"ok": False, "error": "old epoch"}
        writes.append(params["path"])
        return {"ok": True, "result": {}}

    monkeypatch.setattr(binding_routes, "get_session_runtime_index", lambda: SimpleNamespace(get=lambda sid: binding))
    monkeypatch.setattr(binding_routes, "get_daemon_registry", lambda: SimpleNamespace(send_request=request))
    runtime = ProjectRuntime(runtime_type="daemon", home_path="/home/user", daemon_id="desktop")
    old = await binding_routes.scope_daemon_session(runtime, "session-1")
    binding.runtime_generation = 3
    new = await binding_routes.scope_daemon_session(runtime, "session-1")
    assert new.runtime_generation == 3
    old_again = await binding_routes.scope_daemon_session(old, "session-1")
    with pytest.raises(HTTPException, match="old epoch"):
        await binding_routes.daemon_request(old_again, "write_file", {"path": "late"})
    await binding_routes.daemon_request(new, "write_file", {"path": "current"})
    assert writes == ["current"]
