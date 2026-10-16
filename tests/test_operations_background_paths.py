"""RunSpec background controls must refer to the selected provider's mounts."""
from __future__ import annotations

import asyncio
import os
import subprocess
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from blade_agent.host.execution import bg_state
from blade_agent.host.execution.bg_store import BgStore
from blade_agent.server import deps
from blade_agent.server.routes import internal_runner
from test_operations_runtime_binding import _prepare
from blade_agent.host.sandbox.sandbox_service_provider import SandboxServiceProvider
from test_sandbox_engine import _make_engine


pytestmark = pytest.mark.usefixtures("offline_model_metadata")


@pytest.fixture(autouse=True)
def _bss_environment(monkeypatch):
    from test_operations_runtime_binding import _BSSClient

    _BSSClient.instances.clear()
    _BSSClient.remove_error = None
    monkeypatch.setenv("BLADE_SERVICE_SANDBOX_URL", "sandbox:9090")
    monkeypatch.setenv("BLADE_SANDBOX_SERVICE_TOKEN", "service-token")
    monkeypatch.setattr(
        "blade_agent.host.sandbox._blade_sandbox_client.BladeSandboxGrpcClient",
        _BSSClient,
    )


async def _spec_and_mounts(tmp_path, monkeypatch, kind):
    (tmp_path / "skills").mkdir(exist_ok=True)
    if kind == "analytics":
        worker, session_id, provider, _output, _home = _prepare(tmp_path)
    else:
        owner = _make_engine(tmp_path)
        user_home = tmp_path / "os-user-home"
        user_home.mkdir()
        owner.session_manager.register_user_home("alice", user_home)
        session_id = owner.create_session("Ordinary", user_id="alice")
        worker = _make_engine(tmp_path)
        # Both workers see the same authoritative HOME used by the BSS mount.
        worker.session_manager.register_user_home("alice", user_home)
        provider = SandboxServiceProvider(
            object(),
            user_id="alice",
            session_id=session_id,
            workspace_root=worker.session_manager.sandbox_workspace_for_session(session_id),
            workspace_path=worker.session_manager.workspace_display_path(session_id),
            session_skill_root=worker.session_manager.sandbox_skill_root(session_id),
        )
        worker._execution_runtime.register_sandbox_provider(session_id, provider)
        if kind == "volume":
            monkeypatch.setattr(worker, "_uses_home_volume", lambda _: True)
    provider = worker._execution_runtime.runtime_for_session(session_id).sandbox.provider
    # This helper only inspects the runner spec and host mounts. Sandbox
    # lifecycle and wrapper staging are covered by the provider's own tests.
    monkeypatch.setattr(provider, "_ensure_container", AsyncMock())
    monkeypatch.setattr(
        provider._background, "stage_wrapper_for_sandbox", AsyncMock()
    )
    monkeypatch.setattr(worker, "_pre_chat_resource_sync", AsyncMock())
    monkeypatch.setattr(internal_runner, "_registry_token", AsyncMock(return_value=None))
    monkeypatch.setattr(deps, "_api_key_store", SimpleNamespace(first_active_v3_plaintext=lambda _: "test-token"))
    loop_thread, path_threads = threading.get_ident(), []
    if kind == "analytics":
        original_path = provider._background.container_root

        def container_root():
            path_threads.append(threading.get_ident())
            return original_path()

        monkeypatch.setattr(provider._background, "container_root", container_root)
    spec = await internal_runner.get_run_spec(internal_runner.RunLookup(
        session_id=session_id, user_id="alice", input=internal_runner.ChatInput(message="分析", headless=kind == "analytics"),
    ), None, worker)
    if kind == "analytics":
        assert path_threads and all(thread != loop_thread for thread in path_threads)
    else:
        assert not path_threads
    return spec, provider, None


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["analytics", "persistent", "volume"])
async def test_run_spec_background_paths_match_actual_configured_mount(tmp_path, monkeypatch, kind):
    spec, provider, volumes = await _spec_and_mounts(tmp_path, monkeypatch, kind)
    if kind == "analytics":
        assert volumes is None
        assert spec["sandbox_service_spec"]["temporary_task_id"] == provider._temporary_task_id
        assert Path(spec["bg_host_root"]) == provider.background_host_root()
        assert spec["bg_container_root"] == provider._background.container_root()
        assert spec["bg_container_root"].endswith(f"/{spec['session_id']}/bg_logs")
    else:
        assert volumes is None
        assert spec["sandbox_service_spec"]["user_id"] == "alice"
        assert Path(spec["bg_host_root"]) == provider.background_host_root()
        assert spec["bg_container_root"] == provider._background.container_root()
        assert spec["bg_container_root"].endswith(f"/{spec['session_id']}/bg_logs")
        assert spec["bg_container_root"] != "/var/blade/bg"
        assert spec["bg_wrapper_path"].endswith(f"/{spec['session_id']}/supervisor/bg_wrapper.sh")
        assert (provider._background.host_root().parent / "supervisor" / "bg_wrapper.sh").is_file()


@pytest.mark.process
@pytest.mark.asyncio
async def test_operations_background_wrapper_writes_result_visible_to_owner(tmp_path, monkeypatch):
    spec, provider, volumes = await _spec_and_mounts(tmp_path, monkeypatch, "analytics")
    control_root = Path(spec["bg_host_root"])
    assert volumes is None
    assert control_root == provider._background.host_root()
    cwd = provider.root
    assert cwd == provider.root
    task_id, nonce = "bg-analytics", "fixed-test-nonce"
    bg_state.prepare_task_dir(control_root / task_id, command="printf '会话: []\\n' > 分析结果.yaml; printf completed", meta={
        "id": task_id, "run_nonce": nonce, "command": "analysis", "description": "分析",
        "cwd": spec["cwd"], "created_at": time.time(),
    })
    wrapper = Path(__file__).resolve().parents[1] / "host/src/blade_agent/host/sandbox/_bg_wrapper.sh"
    # Run the production wrapper in a real process group against the OS home
    # shared with the BSS sandbox.
    result = await asyncio.to_thread(subprocess.run, [
        "setsid", "sh", str(wrapper), task_id, nonce, str(cwd), "-c",
    ], env={**os.environ, "BLADE_BG_ROOT": str(control_root)}, capture_output=True, timeout=5)
    assert result.returncode == 0, result.stderr
    store = BgStore(provider.background_host_root())
    snapshot = store.snapshot(task_id, bg_state.Probe.MISMATCH, now=time.time())
    assert snapshot is not None and snapshot.status == bg_state.BgStatus.SUCCEEDED
    assert snapshot.exit_code == 0 and snapshot.meta.run_nonce == nonce
    assert store.log_tail(task_id, 1) == ["completed"]
    assert (provider.root / "分析结果.yaml").read_text() == "会话: []\n"
