from __future__ import annotations

import json
import asyncio
import io
import os
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException, UploadFile
from fastapi.testclient import TestClient

from blade_agent.server.app import create_app
from blade_agent.server.deps import (
    get_background_sessions,
    get_engine,
    get_user_db,
)
from blade_agent.server.routes import _session_file_helpers
from blade_agent.server.routes import _session_daemon_files
from blade_agent.server.routes import sessions as session_routes
from blade_agent.server.routes import app_cli as app_cli_routes
from blade_agent.server.routes._session_file_helpers import (
    _deduplicate_filename,
    _normalize_upload_relative_path,
)
from auth_test_utils import get_current_auth_harness
from blade_agent.server.routes._agent_board_runtime_binding import ProjectRuntime


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


def _auth(user_id: str = "u1") -> dict[str, str]:
    _ensure_user(user_id)
    token = get_current_auth_harness().issue_token(
        sub=user_id,
        preferred_username=f"user-{user_id}",
    )
    return {"Authorization": f"Bearer {token}"}


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    app = create_app(workspace=workspace)
    return TestClient(app)


def _ensure_user(user_id: str = "u1", username: str | None = None) -> None:
    user_db = get_user_db()
    if user_db.get_by_id(user_id) is None:
        user_db.ensure_casdoor_user(user_id, username or f"user-{user_id}")


def _create_session(user_id: str = "u1") -> tuple[str, Path]:
    _ensure_user(user_id)
    engine = get_engine()
    session_id = engine.create_session("file-route-test", user_id=user_id)
    sandbox = engine.get_session_sandbox(session_id)
    return session_id, sandbox


@pytest.fixture
def allow_app_cli_command(monkeypatch: pytest.MonkeyPatch) -> None:
    async def allow(_engine: object, _session_id: str, _command: str) -> None:
        return None

    monkeypatch.setattr(app_cli_routes, "_ensure_command_available", allow)


def test_app_cli_route_installs_python_under_business_command(
    tmp_path: Path,
    allow_app_cli_command: None,
) -> None:
    client = _make_client(tmp_path)
    session_id, _sandbox = _create_session()
    engine = get_engine()
    app_state = engine.session_manager.runtime_state_dir(session_id) / "app-cli"

    response = client.post(
        f"/api/sessions/{session_id}/app-cli",
        headers=_auth(),
        data={"command": "library", "runtime": "python"},
        files={"file": ("library_cli.py", b"print('ok')\n", "text/x-python")},
    )

    assert response.status_code == 200
    assert response.json()["command"] == "library"
    manifest = json.loads((app_state / "attachment.json").read_text())
    generation = manifest["generation"]
    launcher = app_state / "generations" / generation / "bin" / "library"
    assert launcher.stat().st_mode & 0o111
    assert "/usr/local/bin/python3" in launcher.read_text(encoding="utf-8")
    assert manifest["runtime"] == "python"
    runtime = app_cli_routes.get_app_cli_runtime(
        engine,
        session_id,
        context_snapshot_id="a" * 64,
    )
    assert runtime["command"] == "library"
    assert app_cli_routes.take_app_cli_generation(runtime) == generation
    assert runtime["BLADE_INTERNAL_APP_BIN"].endswith(f"/app-cli/generations/{generation}/bin")
    assert "PATH" not in runtime
    assert runtime["BLADE_APP_CONTEXT_FILE"].endswith(
        "/.blade/runtime/" + session_id + f"/app-cli/contexts/{'a' * 64}.json"
    )

    updated = client.post(
        f"/api/sessions/{session_id}/app-cli",
        headers=_auth(),
        data={"command": "library", "runtime": "executable"},
        files={"file": ("library", b"ELF-test", "application/octet-stream")},
    )
    assert updated.status_code == 200
    updated_manifest = json.loads((app_state / "attachment.json").read_text())
    updated_generation = updated_manifest["generation"]
    updated_launcher = app_state / "generations" / updated_generation / "bin" / "library"
    assert "/usr/local/bin/python3" not in updated_launcher.read_text(encoding="utf-8")
    executable = app_state / "generations" / updated_generation / "asset" / "main"
    assert executable.stat().st_mode & 0o111
    assert launcher.is_file()


@pytest.mark.parametrize("umask", [0o022, 0o027, 0o077], ids=["default", "group", "private"])
def test_app_cli_identical_upload_reuses_complete_installation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    allow_app_cli_command: None,
    umask: int,
) -> None:
    client = _make_client(tmp_path)
    session_id, _ = _create_session()
    path = f"/api/sessions/{session_id}/app-cli"
    payload = {"command": "library", "runtime": "python"}
    files = {"file": ("library.py", b"print('ok')\n")}
    headers = _auth()
    previous_umask = os.umask(umask)
    try:
        first = client.post(path, headers=headers, data=payload, files=files)
    finally:
        os.umask(previous_umask)
    assert first.status_code == 200

    def unexpected(*_args: object, **_kwargs: object) -> None:
        pytest.fail("identical registration must not probe or write")

    monkeypatch.setattr(app_cli_routes, "_ensure_command_available", unexpected)
    monkeypatch.setattr(app_cli_routes, "_atomic_write_at", unexpected)
    repeated = client.post(path, headers=headers, data=payload, files=files)
    assert repeated.status_code == 200
    assert repeated.json() == first.json()
    assert (
        client.post(path, headers=_auth("u2"), data=payload, files=files).status_code
        == 403
    )
    get_background_sessions()[session_id] = SimpleNamespace(done=lambda: False)
    try:
        assert (
            client.post(path, headers=headers, data=payload, files=files).status_code
            == 409
        )
    finally:
        get_background_sessions().pop(session_id, None)


@pytest.mark.parametrize("changed", ["asset", "launcher", "source_name"])
def test_app_cli_repeated_upload_repairs_or_updates_changed_installation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    allow_app_cli_command: None,
    changed: str,
) -> None:
    client = _make_client(tmp_path)
    session_id, _ = _create_session()
    path = f"/api/sessions/{session_id}/app-cli"
    payload = {"command": "library", "runtime": "python"}
    content = b"print('ok')\n"
    headers = _auth()
    assert (
        client.post(
            path, headers=headers, data=payload, files={"file": ("library.py", content)}
        ).status_code
        == 200
    )
    state = get_engine().session_manager.runtime_state_dir(session_id) / "app-cli"
    manifest = json.loads((state / "attachment.json").read_text())
    generation = state / "generations" / manifest["generation"]
    if changed != "source_name":
        target = generation / ("asset/main.py" if changed == "asset" else "bin/library")
        target.unlink()
    probes: list[str] = []

    async def probe(_engine: object, _session_id: str, command: str) -> None:
        probes.append(command)

    monkeypatch.setattr(app_cli_routes, "_ensure_command_available", probe)
    filename = "renamed.py" if changed == "source_name" else "library.py"
    response = client.post(
        path, headers=headers, data=payload, files={"file": (filename, content)}
    )
    assert response.status_code == 200
    assert probes == ["library"]
    assert (generation / "asset/main.py").read_bytes() == content
    assert (generation / "bin/library").stat().st_mode & 0o111
    assert (
        json.loads((state / "attachment.json").read_text())["source_name"] == filename
    )


@pytest.mark.asyncio
async def test_app_cli_cancel_keeps_installation_locked_until_worker_finishes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session_id = "cancelled-install"
    engine = SimpleNamespace()
    started = asyncio.Event()
    release = threading.Event()
    loop = asyncio.get_running_loop()
    writes: list[str] = []

    async def allow(*_args: object) -> None:
        pass

    def install(*_args: object, **kwargs: object) -> app_cli_routes.AppCliAttachment:
        writes.append(str(kwargs["command"]))
        if len(writes) == 1:
            loop.call_soon_threadsafe(started.set)
            assert release.wait(3), "test did not release the blocked installation"
        return app_cli_routes.AppCliAttachment(
            command="library", runtime="python", digest="test"
        )

    monkeypatch.setattr(app_cli_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(app_cli_routes, "_get_owned_session", lambda *_args: None)
    monkeypatch.setattr(app_cli_routes, "_session_paths", lambda *_args: None)
    monkeypatch.setattr(app_cli_routes, "_ensure_cli_update_is_idle", allow)
    monkeypatch.setattr(app_cli_routes, "_ensure_command_available", allow)
    monkeypatch.setattr(
        app_cli_routes, "_matching_app_cli_state", lambda *_args, **_kwargs: None
    )
    monkeypatch.setattr(app_cli_routes, "_install_app_cli_state", install)

    def request() -> asyncio.Task:
        return asyncio.create_task(
            app_cli_routes.install_app_cli(
                session_id,
                command="library",
                runtime="python",
                file=UploadFile(io.BytesIO(b"print('ok')"), filename="library.py"),
                auth=SimpleNamespace(user_id="u1"),
            )
        )

    first = request()
    second = None
    try:
        await asyncio.wait_for(started.wait(), 2)
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first
        second = request()
        await asyncio.sleep(0)
        assert app_cli_routes.app_cli_state_lock(session_id).locked()
        assert writes == ["library"]
        release.set()
        assert (await asyncio.wait_for(second, 2)).command == "library"
        assert writes == ["library", "library"]
    finally:
        release.set()
        await asyncio.gather(
            *(task for task in (first, second) if task is not None),
            return_exceptions=True,
        )


def test_app_cli_route_rejects_filename_that_cannot_fit_manifest(
    tmp_path: Path,
    allow_app_cli_command: None,
) -> None:
    client = _make_client(tmp_path)
    session_id, _sandbox = _create_session()

    response = client.post(
        f"/api/sessions/{session_id}/app-cli",
        headers=_auth(),
        data={"command": "library", "runtime": "python"},
        files={
            "file": (
                "文" * (app_cli_routes.MAX_APP_SOURCE_NAME_BYTES + 1),
                b"print('ok')\n",
                "text/x-python",
            )
        },
    )

    assert response.status_code == 422
    assert "filename" in response.json()["detail"]


def test_app_cli_keeps_previous_generation_when_manifest_commit_fails(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    allow_app_cli_command: None,
) -> None:
    client = _make_client(tmp_path)
    session_id, _sandbox = _create_session()
    engine = get_engine()
    app_state = engine.session_manager.runtime_state_dir(session_id) / "app-cli"

    installed = client.post(
        f"/api/sessions/{session_id}/app-cli",
        headers=_auth(),
        data={"command": "library", "runtime": "python"},
        files={"file": ("library.py", b"print('old')\n", "text/x-python")},
    )
    assert installed.status_code == 200
    old_manifest = json.loads((app_state / "attachment.json").read_text())
    old_runtime = app_cli_routes.get_app_cli_runtime(engine, session_id)
    original_write = app_cli_routes._atomic_write_at

    def fail_manifest_commit(
        parent_fd: int,
        name: str,
        content: bytes,
        mode: int,
    ) -> None:
        if name == "attachment.json":
            raise OSError("disk full")
        original_write(parent_fd, name, content, mode)

    monkeypatch.setattr(app_cli_routes, "_atomic_write_at", fail_manifest_commit)
    updated = client.post(
        f"/api/sessions/{session_id}/app-cli",
        headers=_auth(),
        data={"command": "library", "runtime": "executable"},
        files={"file": ("library", b"new-binary", "application/octet-stream")},
    )

    assert updated.status_code == 409
    assert json.loads((app_state / "attachment.json").read_text()) == old_manifest
    assert app_cli_routes.get_app_cli_runtime(engine, session_id) == old_runtime
    old_launcher = app_state / "generations" / old_manifest["generation"] / "bin" / "library"
    assert "/usr/local/bin/python3" in old_launcher.read_text(encoding="utf-8")


def test_app_cli_rejects_symlinked_runtime_state(
    tmp_path: Path,
    allow_app_cli_command: None,
) -> None:
    client = _make_client(tmp_path)
    session_id, _sandbox = _create_session()
    state_dir = get_engine().session_manager.runtime_state_dir(session_id)
    state_dir.mkdir(parents=True, exist_ok=True)
    outside = tmp_path / "outside"
    outside.mkdir()
    (state_dir / "app-cli").symlink_to(outside, target_is_directory=True)

    response = client.post(
        f"/api/sessions/{session_id}/app-cli",
        headers=_auth(),
        data={"command": "library", "runtime": "python"},
        files={"file": ("library.py", b"print('no')\n", "text/x-python")},
    )

    assert response.status_code == 409
    assert list(outside.iterdir()) == []


def test_app_cli_manifest_reader_rejects_fifo_without_blocking(
    tmp_path: Path,
    allow_app_cli_command: None,
) -> None:
    client = _make_client(tmp_path)
    session_id, _sandbox = _create_session()
    engine = get_engine()
    app_state = engine.session_manager.runtime_state_dir(session_id) / "app-cli"
    installed = client.post(
        f"/api/sessions/{session_id}/app-cli",
        headers=_auth(),
        data={"command": "library", "runtime": "python"},
        files={"file": ("library.py", b"print('ok')\n", "text/x-python")},
    )
    assert installed.status_code == 200
    (app_state / "attachment.json").unlink()
    os.mkfifo(app_state / "attachment.json")

    started = time.monotonic()
    runtime = app_cli_routes.get_app_cli_runtime(engine, session_id)

    assert runtime == {}
    assert time.monotonic() - started < 1


def test_app_cli_manifest_reader_rejects_excessive_nesting(
    tmp_path: Path,
    allow_app_cli_command: None,
) -> None:
    client = _make_client(tmp_path)
    session_id, _sandbox = _create_session()
    engine = get_engine()
    app_state = engine.session_manager.runtime_state_dir(session_id) / "app-cli"
    installed = client.post(
        f"/api/sessions/{session_id}/app-cli",
        headers=_auth(),
        data={"command": "library", "runtime": "python"},
        files={"file": ("library.py", b"print('ok')\n", "text/x-python")},
    )
    assert installed.status_code == 200
    nesting = 2000
    (app_state / "attachment.json").write_text(
        "[" * nesting + "]" * nesting,
        encoding="utf-8",
    )

    assert app_cli_routes.get_app_cli_runtime(engine, session_id) == {}


def test_app_cli_prunes_obsolete_generations(
    tmp_path: Path,
    allow_app_cli_command: None,
) -> None:
    client = _make_client(tmp_path)
    session_id, _sandbox = _create_session()
    engine = get_engine()
    app_state = engine.session_manager.runtime_state_dir(session_id) / "app-cli"

    for version in range(5):
        response = client.post(
            f"/api/sessions/{session_id}/app-cli",
            headers=_auth(),
            data={"command": "library", "runtime": "python"},
            files={
                "file": (
                    "library.py",
                    f"print({version})\n".encode(),
                    "text/x-python",
                )
            },
        )
        assert response.status_code == 200

    manifest = json.loads((app_state / "attachment.json").read_text())
    retained = manifest["retained_generations"]
    stored = {entry.name for entry in (app_state / "generations").iterdir() if entry.is_dir()}
    assert len(retained) == app_cli_routes.MAX_RETAINED_APP_CLI_GENERATIONS
    assert stored == set(retained)
    assert manifest["generation"] == retained[0]
    runtime = app_cli_routes.get_app_cli_runtime(engine, session_id)
    assert runtime["BLADE_INTERNAL_APP_BIN"].endswith(f"/generations/{retained[0]}/bin")


def test_app_cli_pruning_tolerates_malformed_obsolete_generation(
    tmp_path: Path,
    allow_app_cli_command: None,
) -> None:
    client = _make_client(tmp_path)
    session_id, _sandbox = _create_session()
    engine = get_engine()
    app_state = engine.session_manager.runtime_state_dir(session_id) / "app-cli"

    for version in range(3):
        response = client.post(
            f"/api/sessions/{session_id}/app-cli",
            headers=_auth(),
            data={"command": "library", "runtime": "python"},
            files={"file": ("library.py", f"print({version})\n".encode())},
        )
        assert response.status_code == 200
    manifest = json.loads((app_state / "attachment.json").read_text())
    obsolete = manifest["retained_generations"][-1]
    (app_state / "generations" / obsolete / "unexpected" / "nested" / "directory").mkdir(
        parents=True
    )

    updated = client.post(
        f"/api/sessions/{session_id}/app-cli",
        headers=_auth(),
        data={"command": "library", "runtime": "python"},
        files={"file": ("library.py", b"print(3)\n")},
    )

    assert updated.status_code == 200
    current = json.loads((app_state / "attachment.json").read_text())["generation"]
    assert app_cli_routes.get_app_cli_runtime(engine, session_id)[
        "BLADE_INTERNAL_APP_BIN"
    ].endswith(f"/generations/{current}/bin")


def test_app_cli_update_rejects_active_chat(
    tmp_path: Path,
    allow_app_cli_command: None,
) -> None:
    client = _make_client(tmp_path)
    session_id, _sandbox = _create_session()
    active = SimpleNamespace(done=lambda: False)
    get_background_sessions()[session_id] = active  # type: ignore[assignment]
    try:
        response = client.post(
            f"/api/sessions/{session_id}/app-cli",
            headers=_auth(),
            data={"command": "library", "runtime": "python"},
            files={"file": ("library.py", b"print('no')\n")},
        )
    finally:
        get_background_sessions().pop(session_id, None)

    assert response.status_code == 409
    assert "active chat" in response.json()["detail"]


@pytest.mark.asyncio
async def test_app_cli_update_rejects_running_background_command() -> None:
    get_background_sessions().pop("session", None)
    engine = SimpleNamespace(
        _execution_runtime=SimpleNamespace(has_running_backgrounds=lambda _session_id: True)
    )

    with pytest.raises(HTTPException, match="background commands") as caught:
        await app_cli_routes._ensure_cli_update_is_idle(engine, "session")

    assert caught.value.status_code == 409


@pytest.mark.asyncio
async def test_app_cli_update_rejects_engine_chat_outside_socket_handler() -> None:
    get_background_sessions().pop("session", None)
    engine = SimpleNamespace(
        _has_running_chat=lambda _session_id: True,
        _execution_runtime=SimpleNamespace(has_running_backgrounds=lambda _session_id: False),
    )

    with pytest.raises(HTTPException, match="active chat") as caught:
        await app_cli_routes._ensure_cli_update_is_idle(engine, "session")

    assert caught.value.status_code == 409


def test_app_cli_route_rejects_platform_command(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    session_id, _sandbox = _create_session()

    response = client.post(
        f"/api/sessions/{session_id}/app-cli",
        headers=_auth(),
        data={"command": "blade", "runtime": "python"},
        files={"file": ("cli.py", b"print('no')\n", "text/x-python")},
    )

    assert response.status_code == 422
    assert "reserved" in response.json()["detail"]


def test_app_cli_rejects_command_installed_in_sandbox(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _make_client(tmp_path)
    session_id, _sandbox = _create_session()

    async def reject(_engine: object, _session_id: str, command: str) -> None:
        raise HTTPException(
            422,
            f"command '{command}' conflicts with a command installed in the sandbox",
        )

    monkeypatch.setattr(app_cli_routes, "_ensure_command_available", reject)
    response = client.post(
        f"/api/sessions/{session_id}/app-cli",
        headers=_auth(),
        data={"command": "git", "runtime": "python"},
        files={"file": ("git.py", b"print('no')\n", "text/x-python")},
    )

    assert response.status_code == 422
    assert "conflicts" in response.json()["detail"]


@pytest.mark.asyncio
async def test_app_cli_command_lookup_uses_configured_path_without_app_bin() -> None:
    calls: list[dict[str, object]] = []
    generation = "a" * 64
    app_bin = f"/root/.blade/runtime/session/app-cli/generations/{generation}/bin"

    class _Runner:
        async def run_command(self, command: str, **kwargs: object) -> SimpleNamespace:
            calls.append({"command": command, **kwargs})
            return SimpleNamespace(exit_code=0, timed_out=False)

    runner = _Runner()
    engine = SimpleNamespace(
        _resolve_tool_env=lambda _session_id, _skill_id: {
            "PATH": f"/custom/bin:{app_bin}:/usr/bin"
        },
        session_manager=SimpleNamespace(
            runtime_state_display_path=lambda _session_id: Path("/root/.blade/runtime/session")
        ),
        _execution_runtime=SimpleNamespace(runtime_for_session=lambda _session_id: runner),
    )

    with pytest.raises(HTTPException, match="conflicts") as caught:
        await app_cli_routes._ensure_command_available(engine, "session", "git")

    assert caught.value.status_code == 422
    assert calls == [
        {
            "command": "command -v git >/dev/null 2>&1",
            "cwd": ".",
            "timeout": 10,
            "env": {"PATH": "/custom/bin:/usr/bin"},
        }
    ]


def test_app_cli_rejects_native_daemon_workspace(tmp_path: Path) -> None:
    engine = SimpleNamespace(
        session_manager=SimpleNamespace(assert_modern_layout=lambda _session_id: None),
        _workspace_context_for_session=lambda _session_id: SimpleNamespace(
            path_namespace="native",
            host_path=tmp_path,
            tool_cwd="/Users/alice/project",
        ),
    )

    with pytest.raises(HTTPException) as caught:
        app_cli_routes._session_paths(engine, "daemon-session")

    assert caught.value.status_code == 422
    assert "Linux sandbox" in caught.value.detail


def test_app_cli_state_is_disabled_on_hosts_without_secure_dir_fd(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = SimpleNamespace(
        session_manager=SimpleNamespace(assert_modern_layout=lambda _session_id: None),
        _workspace_context_for_session=lambda _session_id: SimpleNamespace(
            path_namespace="sandbox"
        ),
    )
    monkeypatch.setattr(
        app_cli_routes,
        "_HOST_SUPPORTS_SECURE_DIR_FD",
        False,
    )

    assert (
        app_cli_routes.get_app_cli_runtime(
            engine,
            "session",
            context_snapshot_id="a" * 64,
        )
        == {}
    )
    with pytest.raises(HTTPException) as caught:
        app_cli_routes._session_paths(engine, "session")
    assert caught.value.status_code == 501


def test_app_context_runtime_does_not_require_a_cli(tmp_path: Path) -> None:
    engine = SimpleNamespace(
        session_manager=SimpleNamespace(
            assert_modern_layout=lambda _session_id: None,
            runtime_state_dir=lambda session_id: tmp_path / ".blade" / "runtime" / session_id,
            runtime_state_display_path=lambda session_id: Path(
                f"/root/.blade/runtime/{session_id}"
            ),
        ),
        _workspace_context_for_session=lambda _session_id: SimpleNamespace(
            path_namespace="sandbox",
            host_path=tmp_path,
            tool_cwd="/root/workspace/session",
        ),
    )

    runtime = app_cli_routes.get_app_cli_runtime(
        engine,
        "session",
        context_snapshot_id="a" * 64,
    )

    assert runtime == {
        "BLADE_APP_CONTEXT_FILE": (f"/root/.blade/runtime/session/app-cli/contexts/{'a' * 64}.json")
    }
    with pytest.raises(ValueError, match="JSON serializable"):
        app_cli_routes.serialize_app_context({"value": float("nan")})
    with pytest.raises(ValueError, match="JSON serializable"):
        app_cli_routes.serialize_app_context({"value": "\ud800"})


def test_app_context_snapshots_remain_stable_for_background_commands(
    tmp_path: Path,
) -> None:
    _make_client(tmp_path)
    session_id, _sandbox = _create_session()
    engine = get_engine()
    contexts_dir = engine.session_manager.runtime_state_dir(session_id) / "app-cli" / "contexts"
    first = app_cli_routes.serialize_app_context({"route": "/books"})
    first_id = app_cli_routes.app_context_snapshot_id(first)
    app_cli_routes.write_app_context(engine, session_id, first_id, first)
    first_file = contexts_dir / f"{first_id}.json"

    assert first_file.read_text(encoding="utf-8") == '{"route":"/books"}\n'
    assert "BLADE_APP_CONTEXT_FILE" not in app_cli_routes.get_app_cli_runtime(
        engine,
        session_id,
    )

    # Go creates this durable metadata before launching the background command.
    task_dir = engine.session_manager.runtime_state_dir(session_id) / "bg_logs" / "bg-1"
    task_dir.mkdir(parents=True)
    (task_dir / "meta.json").write_text(json.dumps({"app_resources": {
        "context_snapshot_id": first_id, "cli_generation": "b" * 64,
    }}))
    assert app_cli_routes.referenced_app_cli_generations(engine, session_id) == {"b" * 64}
    app_cli_routes._APP_BACKGROUND_REFS.pop(session_id, None)
    assert app_cli_routes.referenced_app_context_snapshots(
        engine,
        session_id,
    ) == {first_id}
    second = app_cli_routes.serialize_app_context({"route": "/authors"})
    second_id = app_cli_routes.app_context_snapshot_id(second)
    app_cli_routes.write_app_context(
        engine,
        session_id,
        second_id,
        second,
        app_cli_routes.referenced_app_context_snapshots(engine, session_id),
    )
    second_file = contexts_dir / f"{second_id}.json"

    assert first_file.read_text(encoding="utf-8") == '{"route":"/books"}\n'
    assert second_file.read_text(encoding="utf-8") == '{"route":"/authors"}\n'
    assert app_cli_routes.get_app_cli_runtime(
        engine,
        session_id,
        context_snapshot_id=second_id,
    )["BLADE_APP_CONTEXT_FILE"].endswith(f"/contexts/{second_id}.json")

    third = app_cli_routes.serialize_app_context({"route": "/loans"})
    third_id = app_cli_routes.app_context_snapshot_id(third)
    app_cli_routes.write_app_context(
        engine,
        session_id,
        third_id,
        third,
        app_cli_routes.referenced_app_context_snapshots(engine, session_id),
    )
    third_file = contexts_dir / f"{third_id}.json"

    assert first_file.exists()
    assert not second_file.exists()
    assert third_file.exists()

    app_cli_routes.clear_app_context(
        engine,
        session_id,
        app_cli_routes.referenced_app_context_snapshots(engine, session_id),
    )
    assert first_file.exists()
    assert not third_file.exists()

    (task_dir / "result.json").write_text("{}")
    assert app_cli_routes.referenced_app_cli_generations(engine, session_id) == set()
    app_cli_routes.clear_app_context(
        engine,
        session_id,
        app_cli_routes.referenced_app_context_snapshots(engine, session_id),
    )
    assert not first_file.exists()

    # Independent worker preparations at one admission point must retain both
    # snapshots, including when a peer prepares without an application context.
    from concurrent.futures import ThreadPoolExecutor
    barrier = threading.Barrier(2)
    inputs = ['{"parallel":1}', '{"parallel":2}']
    def prepare(text):
        barrier.wait(timeout=2)
        app_cli_routes.prepare_app_context(engine, session_id, 10, text)
    with ThreadPoolExecutor(max_workers=2) as workers:
        list(workers.map(prepare, inputs))
    files = [contexts_dir / f"{app_cli_routes.app_context_snapshot_id(text)}.json" for text in inputs]
    app_cli_routes.prepare_app_context(engine, session_id, 10, None)
    assert all(file.exists() for file in files)
    app_cli_routes.prepare_app_context(engine, session_id, 11, None)
    assert not any(file.exists() for file in files)
    with pytest.raises(HTTPException) as stale:
        app_cli_routes.prepare_app_context(engine, session_id, 10, inputs[0])
    assert stale.value.status_code == 409


@pytest.mark.asyncio
async def test_restored_background_refs_track_live_cli_generation_and_expire(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _make_client(tmp_path)
    session_id, _sandbox = _create_session()
    engine = get_engine()
    app_state = engine.session_manager.runtime_state_dir(session_id) / "app-cli"
    app_state.mkdir(parents=True)
    generation = "b" * 64
    snapshot_id = "a" * 64
    app_cli_routes.register_app_background(
        engine,
        session_id,
        "bg-live",
        context_snapshot_id=snapshot_id,
        cli_generation=generation,
    )

    app_cli_routes._APP_BACKGROUND_REFS.pop(session_id, None)
    app_cli_routes._RESTORED_APP_BACKGROUND_REF_SESSIONS.discard(session_id)
    commands: list[str] = []
    outputs = iter(["bg-live\n", "bg-live\n", ""])

    class _Runtime:
        async def run_command(self, command: str, **_kwargs: object) -> object:
            commands.append(command)
            return SimpleNamespace(
                output=next(outputs),
                exit_code=0,
                timed_out=False,
            )

    monkeypatch.setattr(
        engine._execution_runtime,
        "runtime_for_session",
        lambda _session_id: _Runtime(),
    )

    await app_cli_routes.reconcile_app_background_refs(engine, session_id)
    assert app_cli_routes.referenced_app_context_snapshots(engine, session_id) == {snapshot_id}
    assert app_cli_routes.referenced_app_cli_generations(engine, session_id) == {generation}
    assert "exitcode" in commands[0]
    assert 'kill -0 -- "-$pgid"' in commands[0]
    with pytest.raises(HTTPException, match="background commands") as caught:
        await app_cli_routes._ensure_cli_update_is_idle(engine, session_id)
    assert caught.value.status_code == 409

    await app_cli_routes.reconcile_app_background_refs(engine, session_id)
    assert app_cli_routes.referenced_app_context_snapshots(engine, session_id) == set()
    assert app_cli_routes.referenced_app_cli_generations(engine, session_id) == set()
    assert not (app_state / "background-contexts.json").exists()


def test_daemon_session_files_uses_authoritative_workspace_resolver(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    binding = SimpleNamespace(
        runtime_type="daemon",
        daemon_id="desktop-a",
        blade_home="/Users/alice/智能助手工作空间/session-a",
    )
    engine = SimpleNamespace(
        session_manager=SimpleNamespace(
            workspace_display_path=lambda _session_id: "/Users/alice/projects/portal"
        )
    )
    runtime = SimpleNamespace(daemon_os="darwin")
    monkeypatch.setattr(
        _session_daemon_files,
        "get_session_runtime_index",
        lambda: SimpleNamespace(get=lambda _session_id: binding),
    )
    monkeypatch.setattr(_session_daemon_files, "get_engine", lambda: engine)
    monkeypatch.setattr(
        _session_daemon_files,
        "_get_readable_session",
        lambda *_args: SimpleNamespace(user_id="owner-a"),
    )
    monkeypatch.setattr(
        _session_daemon_files,
        "_daemon_runtime",
        lambda *_args: runtime,
    )

    selected = _session_daemon_files.daemon_session_files(
        "session-a",
        "viewer-a",
    )

    assert selected is not None
    assert selected.root == "/Users/alice/projects/portal"
    assert selected.runtime is runtime


def test_windows_daemon_session_files_reject_platform_state_case_insensitively() -> None:
    daemon_files = _session_daemon_files.DaemonSessionFiles(
        runtime=ProjectRuntime(
            runtime_type="daemon",
            home_path=r"C:\Users\alice",
            daemon_id="desktop-a",
            daemon_os="windows",
        ),
        root=r"C:\Users\alice",
    )

    with pytest.raises(HTTPException, match="Access denied"):
        daemon_files.resolve(r".BLADE\runtime\session-a")
    with pytest.raises(HTTPException, match="Access denied"):
        daemon_files.resolve(r"C:\Users\alice\.BlAdE\runtime\session-a")


def test_deduplicate_filename_supports_numeric_suffixes_and_multi_suffix(
    tmp_path: Path,
) -> None:
    (tmp_path / "README.md").write_text("base", encoding="utf-8")
    (tmp_path / "README_1.md").write_text("dup", encoding="utf-8")
    (tmp_path / "document.tar.gz").write_text("archive", encoding="utf-8")

    assert _deduplicate_filename(tmp_path, "README.md").name == "README_2.md"
    assert _deduplicate_filename(tmp_path, "README_1.md").name == "README_2.md"
    assert _deduplicate_filename(tmp_path, "document.tar.gz").name == "document_1.tar.gz"


def test_deduplicate_filename_has_attempt_limit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(_session_file_helpers, "MAX_PATH_SUFFIX_ATTEMPTS", 1)
    (tmp_path / "report.txt").write_text("base", encoding="utf-8")
    (tmp_path / "report_1.txt").write_text("conflict", encoding="utf-8")

    with pytest.raises(session_routes.HTTPException) as exc_info:
        _deduplicate_filename(tmp_path, "report.txt")

    assert exc_info.value.status_code == 409
    assert exc_info.value.detail == "Too many conflicting files"


def test_normalize_upload_relative_path_rejects_traversal_and_absolute_paths() -> None:
    assert _normalize_upload_relative_path("folder\\nested\\file.txt") == (
        "folder/nested/file.txt",
        Path("folder") / "nested" / "file.txt",
    )
    assert _normalize_upload_relative_path("../escape.txt") is None
    assert _normalize_upload_relative_path("folder/../escape.txt") is None
    assert _normalize_upload_relative_path("/absolute/file.txt") is None
    assert _normalize_upload_relative_path("C:/absolute/file.txt") is None


def test_app_cli_runtime_reads_session_once_for_each_call(tmp_path):
    from sqlalchemy import event
    from blade_agent.host import db

    _make_client(tmp_path)
    session_id, _ = _create_session()
    engine = get_engine()
    database = db.get_engine(engine.session_manager.workspace / ".sessions.db")
    reads = []
    def count(_conn, _cursor, statement, _params, _ctx, _many):
        if statement.startswith("SELECT sessions."):
            reads.append(statement)
    event.listen(database, "before_cursor_execute", count)
    try:
        for snapshot_id in ("a" * 64, "b" * 64):
            reads.clear()
            runtime = app_cli_routes.get_app_cli_runtime(engine, session_id, context_snapshot_id=snapshot_id)
            assert len(reads) == 1
            assert runtime["BLADE_APP_CONTEXT_FILE"].endswith(f"/{snapshot_id}.json")
    finally:
        event.remove(database, "before_cursor_execute", count)
