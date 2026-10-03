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
from blade_agent.host.sessions.runtime_index import SandboxExecutionBinding
from blade_agent.server import deps
from blade_agent.server.routes import internal_runner
from test_operations_runtime_binding import _prepare
from test_sandbox_docker_provider import _FakeClient
from test_sandbox_engine import _make_engine


pytestmark = pytest.mark.usefixtures("offline_model_metadata")


async def _spec_and_mounts(tmp_path, monkeypatch, kind):
    (tmp_path / "skills").mkdir(exist_ok=True)
    if kind == "analytics":
        _owner, session_id, _original = _prepare(tmp_path)
    else:
        owner = _make_engine(tmp_path)
        session_id = owner.create_session("Ordinary", user_id="alice")
    worker = _make_engine(tmp_path)
    if kind == "volume":
        monkeypatch.setattr(worker, "_uses_home_volume", lambda _: True)
    provider = worker._execution_runtime.runtime_for_session(session_id).sandbox.provider
    client = _FakeClient()
    monkeypatch.setattr(provider, "_get_client", lambda: client)
    monkeypatch.setattr("blade_agent.host.sandbox.docker.current_container_id", lambda: None)
    monkeypatch.setattr("blade_agent.host.sandbox.docker_runtime.current_container_id", lambda: None)
    monkeypatch.setattr(provider, "_ensure_appmirrord", AsyncMock())
    await provider._create_container("default")
    monkeypatch.setattr(worker, "_pre_chat_resource_sync", AsyncMock())
    monkeypatch.setattr(internal_runner, "_registry_token", AsyncMock(return_value=None))
    monkeypatch.setattr(deps, "get_session_runtime_index", lambda: SimpleNamespace(get=lambda _: None))
    monkeypatch.setattr(deps, "_api_key_store", SimpleNamespace(first_active_v3_plaintext=lambda _: "test-token"))
    monkeypatch.setattr(provider, "get_runner_binding", AsyncMock(return_value=SandboxExecutionBinding("127.0.0.1:12345", "container")))
    loop_thread, path_threads = threading.get_ident(), []
    original_path = provider._background_container_root

    def container_root():
        path_threads.append(threading.get_ident())
        return original_path()

    monkeypatch.setattr(provider, "_background_container_root", container_root)
    spec = await internal_runner.get_run_spec(internal_runner.RunLookup(
        session_id=session_id, user_id="alice", input=internal_runner.ChatInput(message="分析", headless=kind == "analytics"),
    ), None, worker)
    assert path_threads and all(thread != loop_thread for thread in path_threads)
    return spec, provider, client.containers.run_calls[0]["volumes"]


def _mounted_path(runtime_path, volumes):
    matches = [(Path(item["bind"]), Path(source)) for source, item in volumes.items()
               if Path(runtime_path).is_relative_to(item["bind"])]
    assert matches, f"runtime path is not mounted: {runtime_path}"
    target, source = max(matches, key=lambda item: len(item[0].parts))
    return source / Path(runtime_path).relative_to(target)


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["analytics", "persistent", "volume"])
async def test_run_spec_background_paths_match_actual_configured_mount(tmp_path, monkeypatch, kind):
    spec, provider, volumes = await _spec_and_mounts(tmp_path, monkeypatch, kind)
    assert Path(spec["bg_host_root"]) == provider.background_host_root()
    assert spec["bg_container_root"] == provider._background_container_root()
    assert _mounted_path(spec["bg_container_root"], volumes) == Path(spec["bg_host_root"])


@pytest.mark.process
@pytest.mark.asyncio
async def test_operations_background_wrapper_writes_result_visible_to_owner(tmp_path, monkeypatch):
    spec, provider, volumes = await _spec_and_mounts(tmp_path, monkeypatch, "analytics")
    control_root = Path(spec["bg_host_root"])
    assert _mounted_path(spec["bg_container_root"], volumes) == control_root
    cwd = _mounted_path(spec["cwd"], volumes)
    assert cwd == provider.root
    task_id, nonce = "bg-analytics", "fixed-test-nonce"
    bg_state.prepare_task_dir(control_root / task_id, command="printf '会话: []\\n' > 分析结果.yaml; printf completed", meta={
        "id": task_id, "run_nonce": nonce, "command": "analysis", "description": "分析",
        "cwd": spec["cwd"], "created_at": time.time(),
    })
    wrapper = Path(__file__).resolve().parents[1] / "host/src/blade_agent/host/sandbox/_bg_wrapper.sh"
    # Run the unchanged production wrapper in a real process group. Docker path
    # translation comes from its actual construction arguments, not a live mount.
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
