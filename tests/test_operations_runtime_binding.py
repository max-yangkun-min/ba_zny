"""Operations analytics temporary sandboxes are created and removed through BSS."""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from blade_agent.host.operations_analytics.runtime import prepare_session_delete, temporary_workspace
from blade_agent.host.sandbox.runner_spec import runner_sandbox_spec
from blade_agent.server import headless_validators
from test_sandbox_engine import _make_engine


class _BSSClient:
    instances: list["_BSSClient"] = []
    remove_error: Exception | None = None

    def __init__(self, target: str, token: str) -> None:
        self.target = target
        self.token = token
        self.removed: list[tuple[str, str]] = []
        self.remove_temporary = AsyncMock(side_effect=self._remove)
        self.reconcile_session_skills = AsyncMock(
            return_value=SimpleNamespace(needs_push=False)
        )
        self.close = AsyncMock()
        type(self).instances.append(self)

    async def _remove(self, *, user_id: str, task_id: str) -> bool:
        if type(self).remove_error is not None:
            raise type(self).remove_error
        self.removed.append((user_id, task_id))
        return True


@pytest.fixture(autouse=True)
def _bss_env(monkeypatch):
    _BSSClient.instances.clear()
    _BSSClient.remove_error = None
    monkeypatch.setenv("BLADE_SERVICE_SANDBOX_URL", "sandbox:9090")
    monkeypatch.setenv("BLADE_SANDBOX_SERVICE_TOKEN", "service-token")
    monkeypatch.setattr(
        "blade_agent.host.sandbox._blade_sandbox_client.BladeSandboxGrpcClient",
        _BSSClient,
    )


def _prepare(tmp_path: Path):
    owner = _make_engine(tmp_path)
    session_id = "ops-analytics-batch"
    home = tmp_path / "os-user-home"
    home.mkdir()
    owner.session_manager.register_user_home("alice", home)
    owner.set_sandbox_subject_resolver(lambda _user: "oauth-alice")
    output = home / ".blade" / "operations-analytics" / session_id
    output.mkdir(parents=True)
    owner.session_manager.create_session(
        session_id, "Operations", user_id="alice", is_headless=True,
        workspace_path=str(output), materialize_workspace=False,
    )
    provider = owner.create_temporary_sandbox_provider(output, session_id, user_id="alice")
    owner._execution_runtime.register_sandbox_provider(session_id, provider)
    headless_validators.save(owner.session_manager, session_id, {
        "type": "operations_analytics", "params": {
            "output_dir": str(output),
            "container_dir": "/root/.blade/operations-analytics/" + session_id,
        },
    })
    return owner, session_id, provider, output, home


@pytest.mark.asyncio
async def test_analytics_run_spec_uses_bss_temporary_identity_and_never_serializes_docker(tmp_path):
    owner, session_id, provider, output, _home = _prepare(tmp_path)
    spec = runner_sandbox_spec(provider)
    assert spec["sandbox_service"] == {
        "user_id": "oauth-alice",
        "image_tag": "",
        "sandbox_type": "temporary-" + __import__("hashlib").sha256(session_id.encode()).hexdigest()[:24],
        "temporary_task_id": session_id,
    }
    assert "sandbox_spec" not in spec
    assert output == provider.root
    assert provider.CONTAINER_SESSION_DIR == "/root/.blade/operations-analytics/" + session_id
    await provider.stop()
    assert _BSSClient.instances[0].removed == [("oauth-alice", session_id)]
    assert owner._execution_runtime._sandbox_provider_overrides[session_id] is provider


def test_temporary_identity_requires_exact_validated_workspace(tmp_path):
    owner, session_id, _provider, output, home = _prepare(tmp_path)
    session = owner.session_manager.index.get(session_id)
    assert temporary_workspace(owner.session_manager, session_id, session) == output

    marker = owner.session_manager.blade_meta_dir(session_id) / "headless-validator.json"
    marker.unlink()
    with pytest.raises(RuntimeError, match="临时工作区配置无效"):
        temporary_workspace(owner.session_manager, session_id, session)

    marker.parent.mkdir(parents=True, exist_ok=True)
    headless_validators.save(owner.session_manager, session_id, {
        "type": "operations_analytics", "params": {
            "output_dir": str(home / ".blade" / "operations-analytics" / "other"),
            "container_dir": "/root/.blade/operations-analytics/" + session_id,
        },
    })
    with pytest.raises(RuntimeError, match="临时工作区配置无效"):
        temporary_workspace(owner.session_manager, session_id, session)


def test_prefix_without_validated_analytics_marker_stays_on_regular_bss(tmp_path, monkeypatch):
    owner = _make_engine(tmp_path)
    session_id = "ops-analytics-ordinary"
    owner.session_manager.create_session(session_id, "Ordinary", user_id="alice", is_headless=True)
    session = owner.session_manager.index.get(session_id)
    assert temporary_workspace(owner.session_manager, session_id, session) is None


def test_native_provider_keeps_priority_over_analytics_marker(tmp_path, monkeypatch):
    owner, session_id, _provider, _output, _home = _prepare(tmp_path)
    native = object()
    monkeypatch.setattr(owner, "_try_create_daemon_provider", lambda *_args: native)
    assert owner._create_sandbox_provider(session_id=session_id) is native


@pytest.mark.asyncio
async def test_guarded_delete_removes_only_bss_temporary_container_then_output(tmp_path):
    owner, session_id, provider, output, _home = _prepare(tmp_path)
    (output / "result.yaml").write_text("result: ok\n", encoding="utf-8")
    session = owner.session_manager.index.get(session_id)
    await prepare_session_delete(owner, session_id, session)
    assert _BSSClient.instances[-1].removed == [("oauth-alice", session_id)]
    assert not output.exists()
    assert session_id not in owner._execution_runtime._runtimes
    assert provider._container_id is None


@pytest.mark.asyncio
async def test_failed_bss_cleanup_retains_task_identity_for_retry(tmp_path):
    owner, session_id, provider, output, _home = _prepare(tmp_path)
    (output / "result.yaml").write_text("result: ok\n", encoding="utf-8")
    _BSSClient.remove_error = RuntimeError("BSS unavailable")
    session = owner.session_manager.index.get(session_id)
    with pytest.raises(RuntimeError, match="BSS unavailable"):
        await prepare_session_delete(owner, session_id, session)
    assert output.exists()
    assert (owner.session_manager.blade_meta_dir(session_id) / "headless-validator.json").exists()
    _BSSClient.remove_error = None
    await prepare_session_delete(owner, session_id, session)
    assert not output.exists()
