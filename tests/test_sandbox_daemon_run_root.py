from pathlib import Path

import pytest

import blade_agent.host.sandbox.docker as docker_module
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

    monkeypatch.setattr(docker_module, "daemon_run_root_for_user", lambda _user_id: preferred)
    monkeypatch.setattr(Path, "mkdir", fail_preferred_mkdir)

    provider = DockerSandboxProvider(
        tmp_path / "session", session_id="session-1", user_id="user-1"
    )

    assert provider._daemon_run_root != preferred
    assert provider._daemon_run_root.parent.name.startswith("blade-agent-daemon-")
    assert provider._daemon_run_root.stat().st_mode & 0o777 == 0o700
