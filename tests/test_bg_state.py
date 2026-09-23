"""State derivation for sandbox background tasks.

These are pure-function tests: they build a control directory on disk and assert
the derived status. No Docker, no sleeping, no shared state.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from blade_agent.host.execution import bg_state as bg
from blade_agent.host.execution.bg_state import (
    BgStatus,
    FailureReason,
    Probe,
    StopReason,
)

NONCE = "a" * 32


def test_prepare_task_dir_rejects_collision_without_deleting_state(tmp_path: Path) -> None:
    task_dir = tmp_path / "bg-12345678"
    bg.prepare_task_dir(task_dir, command="first", meta={"id": task_dir.name})
    artifact = task_dir / "artifacts" / "saved.txt"
    artifact.write_text("keep", encoding="utf-8")

    with pytest.raises(FileExistsError):
        bg.prepare_task_dir(task_dir, command="second", meta={"id": task_dir.name})

    assert (task_dir / bg.CMD_FILE).read_text(encoding="utf-8") == "first"
    assert artifact.read_text(encoding="utf-8") == "keep"


def make_task(root: Path, task_id: str = "bg-1234", *, created_at: float = 1000.0) -> Path:
    task_dir = root / task_id
    task_dir.mkdir(parents=True, exist_ok=True)
    bg.atomic_write_json(
        task_dir / bg.META_FILE,
        {
            "id": task_id,
            "command": "sleep 5",
            "description": "demo",
            "cwd": ".",
            "run_nonce": NONCE,
            "created_at": created_at,
        },
    )
    return task_dir


def write_result(task_dir: Path, **fields: object) -> None:
    payload = {
        "run_nonce": NONCE,
        "exit_code": 0,
        "signal_forwarded": False,
        "log_budget_hit": False,
        "ended_at": 1100.0,
    }
    payload.update(fields)
    bg.atomic_write_json(task_dir / bg.RESULT_FILE, payload)


def derive(task_dir: Path, probe: Probe, now: float = 1010.0):
    meta = bg.read_meta(task_dir)
    assert meta is not None
    return bg.derive_status(task_dir, meta=meta, probe=probe, now=now)


# --- live states -------------------------------------------------------------


def test_no_pgid_within_grace_is_starting(tmp_path: Path) -> None:
    task_dir = make_task(tmp_path)
    assert derive(task_dir, Probe.UNKNOWN, now=1005.0).status is BgStatus.STARTING


def test_no_pgid_past_grace_is_start_failed(tmp_path: Path) -> None:
    task_dir = make_task(tmp_path)
    snapshot = derive(task_dir, Probe.UNKNOWN, now=1000.0 + bg.START_GRACE_SECONDS + 1)
    assert snapshot.status is BgStatus.FAILED
    assert snapshot.failure_reason is FailureReason.START_FAILED


def test_probe_match_is_running(tmp_path: Path) -> None:
    task_dir = make_task(tmp_path)
    (task_dir / bg.PGID_FILE).write_text("4242", encoding="utf-8")
    assert derive(task_dir, Probe.MATCH).status is BgStatus.RUNNING


def test_probe_match_with_stop_request_is_cancelling(tmp_path: Path) -> None:
    task_dir = make_task(tmp_path)
    (task_dir / bg.PGID_FILE).write_text("4242", encoding="utf-8")
    bg.atomic_write_json(
        task_dir / bg.STOP_REQUEST_FILE,
        {"reason": StopReason.USER_STOP.value, "requested_at": 1005.0},
    )
    assert derive(task_dir, Probe.MATCH).status is BgStatus.CANCELLING


def test_probe_unknown_never_synthesizes_a_terminal_state(tmp_path: Path) -> None:
    """A Docker hiccup must not turn a live task into `lost`."""
    task_dir = make_task(tmp_path)
    (task_dir / bg.PGID_FILE).write_text("4242", encoding="utf-8")
    snapshot = derive(task_dir, Probe.UNKNOWN, now=99999.0)
    assert snapshot.status is BgStatus.RUNNING
    assert not snapshot.is_terminal


def test_probe_mismatch_without_stop_request_is_lost(tmp_path: Path) -> None:
    task_dir = make_task(tmp_path)
    (task_dir / bg.PGID_FILE).write_text("4242", encoding="utf-8")
    assert derive(task_dir, Probe.MISMATCH).status is BgStatus.LOST


def test_probe_mismatch_with_stop_request_is_cancelled(tmp_path: Path) -> None:
    """KILL takes the wrapper down too, so no result.json is ever written."""
    task_dir = make_task(tmp_path)
    (task_dir / bg.PGID_FILE).write_text("4242", encoding="utf-8")
    bg.atomic_write_json(
        task_dir / bg.STOP_REQUEST_FILE,
        {"reason": StopReason.USER_STOP.value, "requested_at": 1005.0},
    )
    assert derive(task_dir, Probe.MISMATCH).status is BgStatus.CANCELLED


# --- terminal classification -------------------------------------------------


def test_exit_zero_wins_over_stop_request(tmp_path: Path) -> None:
    """A command that trapped SIGTERM and exited cleanly succeeded."""
    task_dir = make_task(tmp_path)
    bg.atomic_write_json(
        task_dir / bg.STOP_REQUEST_FILE,
        {"reason": StopReason.USER_STOP.value, "requested_at": 1005.0},
    )
    write_result(task_dir, exit_code=0, signal_forwarded=True)
    snapshot = derive(task_dir, Probe.MISMATCH)
    assert snapshot.status is BgStatus.SUCCEEDED


def test_self_exit_143_is_failed_not_cancelled(tmp_path: Path) -> None:
    """`sh -c 'exit 143'` must not be mistaken for death by SIGTERM.

    This is the case that made the `128 + signal` approach unimplementable.
    """
    task_dir = make_task(tmp_path)
    write_result(task_dir, exit_code=143, signal_forwarded=False)
    snapshot = derive(task_dir, Probe.MISMATCH)
    assert snapshot.status is BgStatus.FAILED
    assert snapshot.failure_reason is None


def test_signal_forwarded_with_stop_request_is_cancelled(tmp_path: Path) -> None:
    task_dir = make_task(tmp_path)
    bg.atomic_write_json(
        task_dir / bg.STOP_REQUEST_FILE,
        {"reason": StopReason.USER_STOP.value, "requested_at": 1005.0},
    )
    write_result(task_dir, exit_code=143, signal_forwarded=True)
    assert derive(task_dir, Probe.MISMATCH).status is BgStatus.CANCELLED


def test_signal_forwarded_without_stop_request_is_failed(tmp_path: Path) -> None:
    """Killed by something outside the platform: report it as a failure."""
    task_dir = make_task(tmp_path)
    write_result(task_dir, exit_code=143, signal_forwarded=True)
    assert derive(task_dir, Probe.MISMATCH).status is BgStatus.FAILED


# --- synthesized results -----------------------------------------------------


def test_synthesized_lost_survives_restart(tmp_path: Path) -> None:
    task_dir = make_task(tmp_path)
    (task_dir / bg.PGID_FILE).write_text("4242", encoding="utf-8")
    bg.atomic_write_json(
        task_dir / bg.SYNTHESIZED_RESULT_FILE,
        bg.build_synthesized_result(reason="wrapper_gone", ended_at=1050.0),
    )
    # A fresh scan with no probe information at all still sees the terminal state.
    assert derive(task_dir, Probe.UNKNOWN, now=99999.0).status is BgStatus.LOST


def test_real_result_supersedes_synthesized_lost(tmp_path: Path) -> None:
    """The one permitted terminal transition: `lost` corrected by the truth."""
    task_dir = make_task(tmp_path)
    bg.atomic_write_json(
        task_dir / bg.SYNTHESIZED_RESULT_FILE,
        bg.build_synthesized_result(reason="wrapper_gone", ended_at=1050.0),
    )
    assert derive(task_dir, Probe.MISMATCH).status is BgStatus.LOST

    write_result(task_dir, exit_code=0)
    snapshot = derive(task_dir, Probe.MISMATCH)
    assert snapshot.status is BgStatus.SUCCEEDED
    assert snapshot.result is not None
    assert not snapshot.result.synthesized


def test_synthesized_with_stop_request_is_cancelled(tmp_path: Path) -> None:
    task_dir = make_task(tmp_path)
    bg.atomic_write_json(
        task_dir / bg.STOP_REQUEST_FILE,
        {"reason": StopReason.USER_STOP.value, "requested_at": 1005.0},
    )
    bg.atomic_write_json(
        task_dir / bg.SYNTHESIZED_RESULT_FILE,
        bg.build_synthesized_result(reason="killed", ended_at=1050.0),
    )
    assert derive(task_dir, Probe.UNKNOWN).status is BgStatus.CANCELLED


# --- corrupt / partial input -------------------------------------------------


@pytest.mark.parametrize(
    ("payload", "case"),
    [("", "empty"), ("{", "truncated"), ("not json", "garbage"), ("[]", "wrong_type")],
    ids=["empty", "truncated", "garbage", "wrong_type"],
)
def test_corrupt_result_is_ignored_not_fatal(tmp_path: Path, payload: str, case: str) -> None:
    task_dir = make_task(tmp_path)
    (task_dir / bg.PGID_FILE).write_text("4242", encoding="utf-8")
    (task_dir / bg.RESULT_FILE).write_text(payload, encoding="utf-8")
    # Falls through to the live path rather than raising.
    assert derive(task_dir, Probe.MATCH).status is BgStatus.RUNNING


def test_corrupt_meta_yields_none(tmp_path: Path) -> None:
    task_dir = tmp_path / "bg-broken"
    task_dir.mkdir()
    (task_dir / bg.META_FILE).write_text("{oops", encoding="utf-8")
    assert bg.read_meta(task_dir) is None


def test_missing_directory_yields_none(tmp_path: Path) -> None:
    assert bg.read_meta(tmp_path / "absent") is None
    assert bg.read_result(tmp_path / "absent") is None
    assert bg.read_pgid(tmp_path / "absent") is None


@pytest.mark.parametrize(
    "raw", ["", "  ", "abc", "0", "-1", "12x"], ids=["empty", "blank", "text", "zero", "neg", "mixed"]
)
def test_invalid_pgid_is_rejected(tmp_path: Path, raw: str) -> None:
    task_dir = make_task(tmp_path)
    (task_dir / bg.PGID_FILE).write_text(raw, encoding="utf-8")
    assert bg.read_pgid(task_dir) is None


# --- atomic write ------------------------------------------------------------


def test_atomic_write_leaves_no_temp_files(tmp_path: Path) -> None:
    target = tmp_path / "meta.json"
    bg.atomic_write_json(target, {"id": "bg-1"})
    assert json.loads(target.read_text(encoding="utf-8")) == {"id": "bg-1"}
    assert [p.name for p in tmp_path.iterdir()] == ["meta.json"]


def test_atomic_write_replaces_existing(tmp_path: Path) -> None:
    target = tmp_path / "meta.json"
    bg.atomic_write_json(target, {"v": 1})
    bg.atomic_write_json(target, {"v": 2})
    assert json.loads(target.read_text(encoding="utf-8")) == {"v": 2}


def test_identity_pattern_includes_nonce(tmp_path: Path) -> None:
    meta = bg.read_meta(make_task(tmp_path))
    assert meta is not None
    assert bg.identity_pattern(meta) == f"bg-1234 {NONCE}"


# --- the full derivation matrix ----------------------------------------------
#
# The cases above document *why* each rule exists. This table exists to prove
# the rules are total: every combination of (result, pgid, probe, stop_request)
# has exactly one defined outcome, so a future change cannot quietly leave a
# combination unhandled.

# result: none | ok | nonzero | signalled | synth
# pgid:   absent | present
# probe:  match | mismatch | unknown
# stop:   no | yes
MATRIX = [
    # no result, no pgid — start window then start failure, regardless of probe
    ("none", False, Probe.MATCH, False, 1005.0, BgStatus.STARTING),
    ("none", False, Probe.MISMATCH, False, 1005.0, BgStatus.STARTING),
    ("none", False, Probe.UNKNOWN, True, 1005.0, BgStatus.STARTING),
    ("none", False, Probe.MATCH, False, 1100.0, BgStatus.FAILED),
    ("none", False, Probe.MISMATCH, True, 1100.0, BgStatus.FAILED),
    # no result, pgid present — the probe decides, stop_request colours it
    ("none", True, Probe.MATCH, False, 1010.0, BgStatus.RUNNING),
    ("none", True, Probe.MATCH, True, 1010.0, BgStatus.CANCELLING),
    ("none", True, Probe.UNKNOWN, False, 1010.0, BgStatus.RUNNING),
    ("none", True, Probe.UNKNOWN, True, 1010.0, BgStatus.CANCELLING),
    ("none", True, Probe.MISMATCH, False, 1010.0, BgStatus.LOST),
    ("none", True, Probe.MISMATCH, True, 1010.0, BgStatus.CANCELLED),
    # a real result always wins over every live signal
    ("ok", True, Probe.MATCH, False, 1010.0, BgStatus.SUCCEEDED),
    ("ok", True, Probe.MATCH, True, 1010.0, BgStatus.SUCCEEDED),
    ("ok", False, Probe.UNKNOWN, True, 1010.0, BgStatus.SUCCEEDED),
    ("nonzero", True, Probe.MATCH, False, 1010.0, BgStatus.FAILED),
    ("nonzero", True, Probe.MISMATCH, True, 1010.0, BgStatus.FAILED),
    ("signalled", True, Probe.MATCH, True, 1010.0, BgStatus.CANCELLED),
    ("signalled", True, Probe.MATCH, False, 1010.0, BgStatus.FAILED),
    # synthesized results are terminal too, and keep their recorded verdict
    ("synth", True, Probe.MATCH, False, 1010.0, BgStatus.LOST),
    ("synth", True, Probe.UNKNOWN, True, 1010.0, BgStatus.CANCELLED),
]


def _apply_result(task_dir: Path, kind: str) -> None:
    if kind == "none":
        return
    if kind == "ok":
        write_result(task_dir, exit_code=0)
    elif kind == "nonzero":
        write_result(task_dir, exit_code=2)
    elif kind == "signalled":
        write_result(task_dir, exit_code=143, signal_forwarded=True)
    elif kind == "synth":
        bg.atomic_write_json(
            task_dir / bg.SYNTHESIZED_RESULT_FILE,
            bg.build_synthesized_result(reason="probe_mismatch", ended_at=1050.0),
        )
    else:  # pragma: no cover - guards the table itself
        raise AssertionError(f"unknown result kind: {kind}")


@pytest.mark.parametrize(
    ("result_kind", "has_pgid", "probe", "has_stop", "now", "expected"),
    MATRIX,
    ids=[
        f"{r}-{'pgid' if p else 'nopgid'}-{pr.value}-{'stop' if s else 'nostop'}-{int(n)}"
        for r, p, pr, s, n, _ in MATRIX
    ],
)
def test_derivation_matrix(
    tmp_path: Path,
    result_kind: str,
    has_pgid: bool,
    probe: Probe,
    has_stop: bool,
    now: float,
    expected: BgStatus,
) -> None:
    task_dir = make_task(tmp_path)
    if has_pgid:
        (task_dir / bg.PGID_FILE).write_text("4242", encoding="utf-8")
    if has_stop:
        bg.atomic_write_json(
            task_dir / bg.STOP_REQUEST_FILE,
            {"reason": StopReason.USER_STOP.value, "requested_at": 1005.0},
        )
    _apply_result(task_dir, result_kind)

    assert derive(task_dir, probe, now=now).status is expected


def test_matrix_covers_every_status() -> None:
    """The table must exercise the whole status enum, not a convenient subset."""
    covered = {expected for *_, expected in MATRIX}
    assert covered == set(BgStatus)
