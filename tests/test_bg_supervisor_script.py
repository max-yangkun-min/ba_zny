from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import time
import tomllib

import pytest


REPO_ROOT = Path(__file__).resolve().parents[1]
SCRIPT_PATH = REPO_ROOT / "host" / "src" / "blade_agent" / "host" / "sandbox" / "_bg_supervisor.sh"
HOST_PYPROJECT = REPO_ROOT / "host" / "pyproject.toml"


def _supervisor_env(tmp_path: Path) -> tuple[dict[str, str], Path, Path]:
    workspace = tmp_path / "workspace"
    bg_root = tmp_path / "bg"
    workspace.mkdir()
    bg_root.mkdir()

    env = os.environ.copy()
    env["BLADE_BG_ROOT"] = str(bg_root)
    env["BLADE_BG_LOG_PATH_PREFIX"] = "/root/智能助手工作空间/test-session/.agent/bg_tasks"
    return env, bg_root, workspace


def _read_status(status_path: Path) -> dict[str, object] | None:
    if not status_path.exists():
        return None
    try:
        return json.loads(status_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:  # tmp+rename 应保证这里永远可解析
        raise AssertionError("status.json must always contain valid JSON") from exc


def _wait_until(
    predicate,
    *,
    timeout: float = 10.0,
    interval: float = 0.05,
    message: str,
):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(interval)
    raise AssertionError(message)


def _wait_for_status(status_path: Path, expected_status: str) -> dict[str, object]:
    return _wait_until(
        lambda: (
            status
            if (status := _read_status(status_path)) is not None
            and status.get("status") == expected_status
            else None
        ),
        message=f"timed out waiting for status={expected_status}",
    )


def _process_group_members(pgid: int) -> list[int]:
    result = subprocess.run(
        ["ps", "-eo", "pgid=,pid="],
        check=True,
        capture_output=True,
        text=True,
    )
    members: list[int] = []
    for line in result.stdout.splitlines():
        parts = line.split()
        if len(parts) != 2:
            continue
        line_pgid, line_pid = parts
        if int(line_pgid) == pgid:
            members.append(int(line_pid))
    return members


def test_bg_supervisor_script_is_posix_sh_and_packaged() -> None:
    assert SCRIPT_PATH.is_file()

    syntax = subprocess.run(
        ["sh", "-n", str(SCRIPT_PATH)],
        check=False,
        capture_output=True,
        text=True,
    )
    assert syntax.returncode == 0, syntax.stderr

    pyproject = tomllib.loads(HOST_PYPROJECT.read_text(encoding="utf-8"))
    force_include = pyproject["tool"]["hatch"]["build"]["targets"]["wheel"]["force-include"]
    assert force_include["src/blade_agent/host/sandbox/_bg_supervisor.sh"] == (
        "blade_agent/host/sandbox/_bg_supervisor.sh"
    )


@pytest.mark.skipif(sys.platform != "linux", reason="requires Linux process-group semantics")
def test_bg_supervisor_start_and_natural_exit_persist_status_and_log(tmp_path: Path) -> None:
    env, bg_root, workspace = _supervisor_env(tmp_path)
    bg_id = "bg-1"
    run_nonce = "nonce-natural-exit"
    bg_dir = bg_root / bg_id
    status_path = bg_dir / "status.json"
    log_path = bg_dir / "combined.log"
    bg_dir.mkdir(parents=True)
    (bg_dir / "cmd.sh").write_text("printf 'ready\\n'; sleep 1", encoding="utf-8")

    supervisor = subprocess.Popen(
        [
            "sh",
            str(SCRIPT_PATH),
            "start",
            bg_id,
            run_nonce,
            str(workspace),
        ],
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )

    running = _wait_for_status(status_path, "running")
    assert running == {
        "run_nonce": run_nonce,
        "status": "running",
        "legacy_status": "running",
        "started_at": running["started_at"],
        "pid": running["pid"],
        "pgid": running["pgid"],
        "exit_code": None,
        "ended_at": None,
        "finished_at": None,
        "log_path": f"/root/智能助手工作空间/test-session/.agent/bg_tasks/{bg_id}/combined.log",
    }
    assert isinstance(running["started_at"], int)
    assert isinstance(running["pid"], int)
    assert isinstance(running["pgid"], int)
    assert running["pid"] == running["pgid"]
    assert (bg_dir / "pid").read_text(encoding="utf-8").strip() == str(running["pid"])
    assert (bg_dir / "pgid").read_text(encoding="utf-8").strip() == str(running["pgid"])

    _wait_until(
        lambda: log_path.exists() and "ready" in log_path.read_text(encoding="utf-8"),
        message="timed out waiting for supervisor log content",
    )

    assert supervisor.wait(timeout=10) == 0

    completed = _wait_for_status(status_path, "succeeded")
    assert completed["run_nonce"] == run_nonce
    assert completed["legacy_status"] == "done"
    assert completed["exit_code"] == 0
    assert isinstance(completed["ended_at"], int)
    assert completed["ended_at"] >= completed["started_at"]
    assert completed["log_path"] == f"/root/智能助手工作空间/test-session/.agent/bg_tasks/{bg_id}/combined.log"
    assert not list(bg_dir.glob("status.json.tmp*"))


@pytest.mark.skipif(sys.platform != "linux", reason="requires Linux process-group semantics")
def test_bg_supervisor_stop_kills_entire_process_group(tmp_path: Path) -> None:
    env, bg_root, workspace = _supervisor_env(tmp_path)
    bg_id = "bg-2"
    run_nonce = "nonce-stop"
    bg_dir = bg_root / bg_id
    status_path = bg_dir / "status.json"
    bg_dir.mkdir(parents=True)
    (bg_dir / "cmd.sh").write_text("sleep 30 & sleep 30 & wait", encoding="utf-8")

    supervisor = subprocess.Popen(
        [
            "sh",
            str(SCRIPT_PATH),
            "start",
            bg_id,
            run_nonce,
            str(workspace),
        ],
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )

    running = _wait_for_status(status_path, "running")
    pgid = int(running["pgid"])
    members = _wait_until(
        lambda: members if len(members := _process_group_members(pgid)) >= 3 else None,
        message="timed out waiting for process group members",
    )
    assert int(running["pid"]) in members

    stop = subprocess.run(
        ["sh", str(SCRIPT_PATH), "stop", bg_id],
        check=False,
        capture_output=True,
        text=True,
        env=env,
    )
    assert stop.returncode == 0, stop.stderr
    assert supervisor.wait(timeout=10) == 0

    completed = _wait_for_status(status_path, "cancelled")
    assert completed["run_nonce"] == run_nonce
    assert completed["legacy_status"] == "failed"
    assert completed["exit_code"] in {137, 143}
    assert isinstance(completed["ended_at"], int)

    _wait_until(
        lambda: not _process_group_members(pgid),
        message="timed out waiting for process group to terminate",
    )
