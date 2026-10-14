"""Behaviour of the background wrapper script itself.

These drive the real shell script with real signals, so they carry the
`process` marker. They exist because the wrapper's ordering constraints (trap
before pgid, forward to the child rather than the group, and re-waiting until
the child is really gone) are the most fragile part of the background task
design: get any of them wrong and `result.json` is either never written or
written too early.
"""

from __future__ import annotations

import json
import os
import signal
import shlex
import subprocess
import time
from pathlib import Path

import pytest

pytestmark = [pytest.mark.process]

WRAPPER = (
    Path(__file__).resolve().parents[1]
    / "host/src/blade_agent/host/sandbox/_bg_wrapper.sh"
)

# Poll instead of sleeping on a fixed budget so the tests stay fast when the
# machine is idle and still pass when it is loaded.
POLL_INTERVAL = 0.05
POLL_TIMEOUT = 20.0


def wait_for(predicate, *, timeout: float = POLL_TIMEOUT):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(POLL_INTERVAL)
    return None


def prepare(tmp_path: Path, command: str, task_id: str = "bg-test") -> tuple[Path, Path]:
    bg_root = tmp_path / "bg"
    task_dir = bg_root / task_id
    task_dir.mkdir(parents=True)
    (task_dir / "cmd.sh").write_text(command, encoding="utf-8")
    return bg_root, task_dir


def run_wrapper(
    bg_root: Path,
    task_id: str,
    *,
    nonce: str = "n0nce",
    cwd: str = ".",
    background: bool = False,
) -> subprocess.Popen | subprocess.CompletedProcess:
    env = {**os.environ, "BLADE_BG_ROOT": str(bg_root)}
    argv = ["sh", str(WRAPPER), task_id, nonce, cwd, "-lc"]
    if background:
        # New session so the test can signal the whole group like the host does.
        return subprocess.Popen(argv, env=env, start_new_session=True)
    return subprocess.run(argv, env=env, capture_output=True, timeout=POLL_TIMEOUT)


def read_result(task_dir: Path) -> dict | None:
    path = task_dir / "result.json"
    if not path.exists():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return None


def test_success_writes_result_and_log(tmp_path: Path) -> None:
    bg_root, task_dir = prepare(tmp_path, "echo hello; exit 0")
    run_wrapper(bg_root, "bg-test")

    result = read_result(task_dir)
    assert result is not None
    assert result["exit_code"] == 0
    assert result["signal_forwarded"] is False
    assert "hello" in (task_dir / "combined.log").read_text(encoding="utf-8")
    assert (task_dir / "pgid").read_text(encoding="utf-8").strip().isdigit()


def test_self_exit_143_is_not_reported_as_signalled(tmp_path: Path) -> None:
    """The exact ambiguity that killed the `128 + signal` design.

    A command exiting 143 on its own must be distinguishable from one killed by
    SIGTERM, and the only reliable discriminator is whether *we* forwarded.
    """
    bg_root, task_dir = prepare(tmp_path, "exit 143")
    run_wrapper(bg_root, "bg-test")

    result = read_result(task_dir)
    assert result is not None
    assert result["exit_code"] == 143
    assert result["signal_forwarded"] is False


def test_group_term_still_writes_result(tmp_path: Path) -> None:
    """Signalling the whole group must not stop the wrapper from reporting.

    The wrapper shares the process group with the child, so a naive handler that
    forwarded to `-$$` would kill itself here and never write `result.json`.
    """
    bg_root, task_dir = prepare(tmp_path, "sleep 30")
    proc = run_wrapper(bg_root, "bg-test", background=True)
    try:
        pgid_file = task_dir / "pgid"
        assert wait_for(lambda: pgid_file.exists() and pgid_file.read_text().strip())
        pgid = int(pgid_file.read_text(encoding="utf-8").strip())

        os.killpg(pgid, signal.SIGTERM)

        result = wait_for(lambda: read_result(task_dir))
        assert result is not None, "wrapper died before writing result.json"
        assert result["signal_forwarded"] is True
        assert result["exit_code"] != 0
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=POLL_TIMEOUT)


def test_wrapper_pid_equals_recorded_pgid(tmp_path: Path) -> None:
    """Identity anchor and signal target must be the same number."""
    bg_root, task_dir = prepare(tmp_path, "sleep 30")
    proc = run_wrapper(bg_root, "bg-test", background=True)
    try:
        pgid_file = task_dir / "pgid"
        assert wait_for(lambda: pgid_file.exists() and pgid_file.read_text().strip())
        recorded = int(pgid_file.read_text(encoding="utf-8").strip())
        assert recorded == proc.pid
        assert os.getpgid(proc.pid) == recorded
    finally:
        proc.kill()
        proc.wait(timeout=POLL_TIMEOUT)


def test_result_is_withheld_while_the_child_ignores_term(tmp_path: Path) -> None:
    """`wait` returns as soon as a trap fires, even with the child still alive.

    Publishing result.json at that moment would let the host treat the stop as
    confirmed and skip KILL escalation — reporting success while the process
    keeps running. The wrapper must re-wait until the pid is really gone.
    """
    task_dir = tmp_path / "bg" / "bg-test"
    ready = task_dir / "child.ready"
    signalled = task_dir / "child.term"
    release = task_dir / "child.release"
    command = (
        f"trap {shlex.quote('touch ' + shlex.quote(str(signalled)))} TERM\n"
        f"touch {shlex.quote(str(ready))}\n"
        f"while [ ! -f {shlex.quote(str(release))} ]; do sleep 0.01; done\n"
    )
    bg_root, task_dir = prepare(tmp_path, command)
    proc = run_wrapper(bg_root, "bg-test", background=True)
    try:
        # The child has installed its trap before the signal; pgid alone only
        # proves that the wrapper exists, not that the child ignores TERM yet.
        assert wait_for(ready.exists)
        pgid = int((task_dir / "pgid").read_text())
        os.killpg(pgid, signal.SIGTERM)
        assert wait_for(signalled.exists)
        assert read_result(task_dir) is None, "result published while child still alive"
        assert proc.poll() is None
        release.touch()
        proc.wait(timeout=POLL_TIMEOUT)
        result = read_result(task_dir)
        assert result is not None and result["signal_forwarded"] is True
    finally:
        release.touch()
        if proc.poll() is None:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait(timeout=POLL_TIMEOUT)


def test_unreachable_cwd_reports_failure_with_reason(tmp_path: Path) -> None:
    bg_root, task_dir = prepare(tmp_path, "echo never")
    run_wrapper(bg_root, "bg-test", cwd=str(tmp_path / "does-not-exist"))

    result = read_result(task_dir)
    assert result is not None
    assert result["exit_code"] == 1
    assert "cwd not accessible" in (task_dir / "combined.log").read_text(encoding="utf-8")


def test_rejects_unknown_shell_flag(tmp_path: Path) -> None:
    bg_root, _ = prepare(tmp_path, "echo hi")
    env = {**os.environ, "BLADE_BG_ROOT": str(bg_root)}
    completed = subprocess.run(
        ["sh", str(WRAPPER), "bg-test", "nonce", ".", "--bogus"],
        env=env,
        capture_output=True,
        timeout=POLL_TIMEOUT,
    )
    assert completed.returncode == 2
