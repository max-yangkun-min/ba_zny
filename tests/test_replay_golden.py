"""The Go replay decision layer mirrors Python through a recorded golden file.

The Go tests replay the golden; this test fails when the golden is stale, which
is what happens if someone edits the decision layer in replay.py without
rerunning `scripts/gen_replay_golden.py`.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
GOLDEN = REPO_ROOT / "ba" / "internal" / "host" / "replay" / "testdata" / "golden.json"


def test_golden_matches_current_replay_layer(tmp_path):
    # Generate into tmp_path so a stale golden fails without rewriting the
    # tracked fixture, which would leave the worktree dirty for later tests.
    out = tmp_path / "golden.json"
    subprocess.run(
        [sys.executable, str(REPO_ROOT / "scripts" / "gen_replay_golden.py"), "--out", str(out)],
        cwd=REPO_ROOT,
        check=True,
        capture_output=True,
    )
    assert json.loads(out.read_text(encoding="utf-8")) == json.loads(
        GOLDEN.read_text(encoding="utf-8")
    ), (
        "ba/internal/host/replay/testdata/golden.json is stale: the replay "
        "decision layer changed. Rerun `uv run python scripts/gen_replay_golden.py` "
        "and update ba/internal/host/replay/."
    )
