from __future__ import annotations

import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

from blade_agent.host.session_skill_mutation import (
    SessionSkillMutationCoordinator,
    SessionSkillMutationLockError,
    SessionSkillMutationLockTimeout,
)


def test_session_skill_mutation_lock_is_reentrant_on_same_thread(
    tmp_path: Path,
) -> None:
    coordinator = SessionSkillMutationCoordinator()
    skill_root = tmp_path / "session" / "skills"

    with coordinator.lock(skill_root):
        with coordinator.lock(skill_root):
            assert coordinator.lock_path(skill_root).is_file()


def test_session_skill_mutation_lock_does_not_serialize_other_roots(
    tmp_path: Path,
) -> None:
    coordinator = SessionSkillMutationCoordinator()
    first_root = tmp_path / "first" / "skills"
    second_root = tmp_path / "second" / "skills"
    first_acquired = threading.Event()
    release_first = threading.Event()

    def hold_first() -> None:
        with coordinator.lock(first_root):
            first_acquired.set()
            assert release_first.wait(timeout=5)

    thread = threading.Thread(target=hold_first)
    thread.start()
    assert first_acquired.wait(timeout=5)
    try:
        with coordinator.lock(second_root, timeout=0.2):
            pass
    finally:
        release_first.set()
        thread.join(timeout=5)
    assert not thread.is_alive()


@pytest.mark.process
def test_session_skill_mutation_lock_times_out_across_processes(
    tmp_path: Path,
) -> None:
    skill_root = tmp_path / "session" / "skills"
    ready_path = tmp_path / "ready"
    script = """
import sys
import time
from pathlib import Path
from blade_agent.host.session_skill_mutation import SessionSkillMutationCoordinator

root = Path(sys.argv[1])
ready = Path(sys.argv[2])
with SessionSkillMutationCoordinator().lock(root):
    ready.write_text("ready", encoding="utf-8")
    time.sleep(10)
"""
    process = subprocess.Popen(
        [sys.executable, "-c", script, str(skill_root), str(ready_path)]
    )
    deadline = time.monotonic() + 5
    while not ready_path.exists() and process.poll() is None:
        if time.monotonic() >= deadline:
            process.terminate()
            pytest.fail("child process did not acquire the mutation lock")
        time.sleep(0.01)

    try:
        started = time.monotonic()
        with pytest.raises(SessionSkillMutationLockTimeout, match="timed out"):
            with SessionSkillMutationCoordinator().lock(skill_root, timeout=0.1):
                pass
        assert time.monotonic() - started < 1
    finally:
        process.terminate()
        process.wait(timeout=5)


def test_session_skill_mutation_lock_wraps_file_lock_errors(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def fail_file_lock(*_args: object) -> None:
        raise OSError("file lock failed")

    monkeypatch.setattr(
        SessionSkillMutationCoordinator,
        "_try_file_lock",
        fail_file_lock,
    )

    with pytest.raises(SessionSkillMutationLockError, match="file lock failed"):
        with SessionSkillMutationCoordinator().lock(tmp_path / "skills"):
            pass
