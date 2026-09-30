"""The old Python task-set contracts now run against the real Go owner locks."""
from __future__ import annotations

import os
from pathlib import Path
import shutil
import subprocess

import pytest

pytestmark = pytest.mark.process


def _run_go_contract(name: str) -> None:
    root = Path(__file__).resolve().parents[1]
    result = subprocess.run(
        [shutil.which("go") or "go", "test", "./internal/runner/loop", "-run", f"^{name}$", "-count=1"],
        cwd=root / "ba", env=os.environ.copy(), capture_output=True, text=True, timeout=60,
    )
    assert result.returncode == 0, result.stdout + result.stderr


def test_sessions_sharing_workspace_can_chat_concurrently() -> None:
    _run_go_contract("TestSharedWorkspaceSessionsRunConcurrently")


def test_chat_reserves_session_before_pre_chat_hook_and_stop_releases_it() -> None:
    # Ownership is now the Go file lock acquired before execution preparation,
    # rather than a Python set whose lifetime matches one await observer.
    _run_go_contract("TestStopDuringPreparationKeepsOwnershipAndReleasesForNextRun")
