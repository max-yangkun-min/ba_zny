from pathlib import Path
from types import SimpleNamespace

import pytest

import blade_agent.host.sandbox.docker as docker_module
import blade_agent.host.sandbox._docker_mount_validation as mount_validation_module
from blade_agent.host.sandbox._docker_file_daemon import DAEMON_MOUNT_PATH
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
    monkeypatch.setattr(mount_validation_module, "current_container_id", lambda: None)
    provider = DockerSandboxProvider(
        tmp_path / "session", session_id="session-1", user_id="user-1"
    )
    sources = expected_persistent_mount_sources(
        provider, "default", docker_module.SandboxCreateError
    )
    mounts = [
        {"Destination": destination, "Source": source}
        for destination, source in sources.items()
    ]
    next(mount for mount in mounts if mount["Destination"] == DAEMON_MOUNT_PATH)[
        "Source"
    ] = str(tmp_path / "old-daemon-root")
    container = SimpleNamespace(attrs={"Mounts": mounts})

    assert persistent_container_mount_mismatch(
        provider, container, "default", docker_module.SandboxCreateError
    )
