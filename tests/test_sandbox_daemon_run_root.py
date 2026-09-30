from pathlib import Path
from types import SimpleNamespace

import pytest

import blade_agent.host.sandbox.docker as docker_module
import blade_agent.host.sandbox._docker_mount_validation as mount_validation_module
import blade_agent.host.sandbox.docker_runtime as docker_runtime_module
from blade_agent.host.sandbox._docker_file_daemon import DAEMON_MOUNT_PATH
from blade_agent.host.sandbox._docker_agent_home import GLOBAL_SKILLS_DIR
from blade_agent.host.sandbox._docker_mount_validation import (
    expected_persistent_mount_sources,
    persistent_container_mount_mismatch,
)
from blade_agent.host.sandbox.docker import DockerSandboxProvider


def test_daemon_run_root_falls_back_when_preferred_path_is_unusable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    preferred = tmp_path / "locked-daemon-root"
    original_mkdir = Path.mkdir

    def fail_preferred_mkdir(path: Path, *args: object, **kwargs: object) -> None:
        if path == preferred:
            raise PermissionError("root-owned daemon directory")
        original_mkdir(path, *args, **kwargs)

    monkeypatch.setattr(
        docker_module, "daemon_run_root_for_user", lambda _user_id: preferred
    )
    monkeypatch.setattr(docker_module.tempfile, "gettempdir", lambda: str(tmp_path))
    monkeypatch.setattr(Path, "mkdir", fail_preferred_mkdir)

    provider = DockerSandboxProvider(
        tmp_path / "session", session_id="session-1", user_id="user-1"
    )

    assert provider._daemon_run_root != preferred
    assert provider._daemon_run_root.parent.name.startswith(
        "blade-agent-daemon-fallback-"
    )
    assert provider._daemon_run_root.stat().st_mode & 0o777 == 0o700


def test_daemon_fallback_path_is_stable_across_processes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(docker_module.tempfile, "gettempdir", lambda: str(tmp_path))
    preferred = tmp_path / "unusable" / "user-hash"

    first = docker_module._fallback_daemon_run_root(preferred)
    second = docker_module._fallback_daemon_run_root(preferred)

    assert first == second
    assert (
        first
        == tmp_path
        / f"blade-agent-daemon-fallback-{docker_module.os.getuid()}"
        / "user-hash"
    )


def test_persistent_container_is_recreated_when_daemon_mount_changes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Both validators model a host-side server. The nested bind-path helper
    # resolves its own module's container detector, not the imported alias.
    monkeypatch.setattr(mount_validation_module, "current_container_id", lambda: None)
    monkeypatch.setattr(docker_runtime_module, "current_container_id", lambda: None)
    def unexpected_docker(*_args, **_kwargs):
        pytest.fail("mount comparison unit must not contact Docker")
    monkeypatch.setattr(docker_module, "get_process_docker_client", unexpected_docker)
    provider = DockerSandboxProvider(
        tmp_path / "session", session_id="session-1", user_id="user-1"
    )
    provider._docker_client = SimpleNamespace(api=SimpleNamespace(inspect_container=unexpected_docker))
    sources = expected_persistent_mount_sources(
        provider, "default", docker_module.SandboxCreateError
    )
    mounts = [
        {"Destination": destination, "Source": source, "RW": destination != GLOBAL_SKILLS_DIR}
        for destination, source in sources.items()
    ]
    container = SimpleNamespace(attrs={"Mounts": mounts})
    assert not persistent_container_mount_mismatch(
        provider, container, "default", docker_module.SandboxCreateError
    )
    next(mount for mount in mounts if mount["Destination"] == DAEMON_MOUNT_PATH)[
        "Source"
    ] = str(tmp_path / "old-daemon-root")

    assert persistent_container_mount_mismatch(
        provider, container, "default", docker_module.SandboxCreateError
    )
