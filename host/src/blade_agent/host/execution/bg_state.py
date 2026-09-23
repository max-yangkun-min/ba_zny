"""Pure state derivation for sandbox background tasks.

The control directory inside the sandbox is the single source of truth:

    <bg_root>/<bg_id>/
      meta.json               command / cwd / description / run_nonce   (host writes)
      cmd.sh                  command text                              (host writes)
      pgid                    wrapper pid, which is also the pgid       (wrapper writes)
      combined.log            stdout+stderr                             (child writes)
      result.json             real terminal result                      (wrapper writes)
      result.synthesized.json terminal result inferred by the host      (host writes)
      stop_request.json       stop reason, written before signalling    (host writes)
      notified                completion notification reached history   (host writes)

`result.json` and `result.synthesized.json` never share a writer, so there is no
race to arbitrate and no compare-and-swap primitive is needed. Reading prefers
the real result, which means a late wrapper write correctly supersedes a
synthesized `lost`.

Everything here is a pure function of the directory contents plus one liveness
probe result, so it is fully testable without Docker.
"""

from __future__ import annotations

import json
import os
import tempfile
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
from typing import Any

META_FILE = "meta.json"
CMD_FILE = "cmd.sh"
PGID_FILE = "pgid"
LOG_FILE = "combined.log"
RESULT_FILE = "result.json"
SYNTHESIZED_RESULT_FILE = "result.synthesized.json"
STOP_REQUEST_FILE = "stop_request.json"
NOTIFIED_FILE = "notified"

#: How long a task may sit without a `pgid` file before it counts as failed to start.
START_GRACE_SECONDS = 20.0


class BgStatus(StrEnum):
    STARTING = "starting"
    RUNNING = "running"
    CANCELLING = "cancelling"
    SUCCEEDED = "succeeded"
    FAILED = "failed"
    CANCELLED = "cancelled"
    LOST = "lost"


TERMINAL_STATUSES = frozenset(
    {BgStatus.SUCCEEDED, BgStatus.FAILED, BgStatus.CANCELLED, BgStatus.LOST}
)


# Only definite results justify starting a new agent run. Lost/cancelled
# notices stay on disk for a later active loop, without keeping a poller alive.
WAKE_STATUSES = frozenset({BgStatus.SUCCEEDED, BgStatus.FAILED})


class StopReason(StrEnum):
    USER_STOP = "user_stop"
    SESSION_TEARDOWN = "session_teardown"
    LOG_BUDGET = "log_budget"


class Probe(StrEnum):
    """Result of checking whether the recorded pgid is still our wrapper.

    ``UNKNOWN`` means the probe itself could not run (container unreachable,
    exec timed out). It must never be treated as ``MISMATCH``: doing so turns a
    transient Docker hiccup into a permanent ``lost`` verdict.
    """

    MATCH = "match"
    MISMATCH = "mismatch"
    UNKNOWN = "unknown"


class FailureReason(StrEnum):
    START_FAILED = "start_failed"
    LOG_BUDGET_EXCEEDED = "log_budget_exceeded"


@dataclass(frozen=True, slots=True)
class BgMeta:
    id: str
    command: str
    description: str
    cwd: str
    run_nonce: str
    created_at: float
    owner: str | None = None


@dataclass(frozen=True, slots=True)
class BgResult:
    exit_code: int | None
    ended_at: float
    run_nonce: str = ""
    signal_forwarded: bool = False
    synthesized: bool = False
    #: Only set on synthesized results: why the host concluded the task ended.
    synthesized_reason: str = ""
    #: The verdict the host reached. Persisted so a re-read cannot downgrade
    #: a decided `failed`/`cancelled` into `lost`.
    synthesized_status: str = ""


@dataclass(frozen=True, slots=True)
class StopRequest:
    reason: StopReason
    requested_at: float


@dataclass(frozen=True, slots=True)
class BgSnapshot:
    """Derived, self-consistent view of one background task."""

    meta: BgMeta
    status: BgStatus
    exit_code: int | None = None
    failure_reason: FailureReason | None = None
    result: BgResult | None = None
    stop_request: StopRequest | None = None

    @property
    def is_terminal(self) -> bool:
        return self.status in TERMINAL_STATUSES


def atomic_write_text(path: Path, content: str) -> None:
    """Write via a temp file in the same directory, then rename.

    Every control file goes through this, not just the terminal result: a
    half-written `meta.json` would break recovery scans just as badly.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    handle = tempfile.NamedTemporaryFile(
        mode="w",
        encoding="utf-8",
        dir=path.parent,
        prefix=f".{path.name}.",
        suffix=".tmp",
        delete=False,
    )
    try:
        with handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(handle.name, path)
    except BaseException:
        try:
            os.unlink(handle.name)
        except OSError:
            pass
        raise


def atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    atomic_write_text(path, json.dumps(payload, ensure_ascii=False))


def prepare_task_dir(task_dir: Path, *, command: str, meta: dict[str, Any]) -> None:
    """建好一个后台任务的控制目录并写入 cmd/meta。

    整块都是同步文件操作，调用方必须在线程里执行（docker provider 走 sandbox
    support 池，local provider 走默认 executor），不要把这几步拆开摊回事件循环。

    控制文件一律原子写：写了一半的 meta.json 对恢复扫描的破坏性和写了一半的
    result 一样大。
    """
    # mkdir must be exclusive: a generated ID can collide with an existing
    # task, including one created by another process. Never remove its state.
    task_dir.mkdir(parents=True, exist_ok=False)
    (task_dir / "artifacts").mkdir(exist_ok=True)
    atomic_write_text(task_dir / CMD_FILE, command)
    (task_dir / CMD_FILE).chmod(0o700)
    atomic_write_json(task_dir / META_FILE, meta)


def _load_json(path: Path) -> dict[str, Any] | None:
    try:
        raw = path.read_text(encoding="utf-8")
    except (FileNotFoundError, NotADirectoryError):
        return None
    except OSError:
        return None
    try:
        parsed = json.loads(raw)
    except (json.JSONDecodeError, ValueError):
        return None
    return parsed if isinstance(parsed, dict) else None


def read_meta(task_dir: Path) -> BgMeta | None:
    payload = _load_json(task_dir / META_FILE)
    if payload is None:
        return None
    task_id = str(payload.get("id") or "").strip()
    if not task_id:
        return None
    created_at = payload.get("created_at")
    owner = payload.get("owner")
    return BgMeta(
        id=task_id,
        command=str(payload.get("command") or ""),
        description=str(payload.get("description") or ""),
        cwd=str(payload.get("cwd") or "."),
        run_nonce=str(payload.get("run_nonce") or ""),
        created_at=float(created_at) if isinstance(created_at, int | float) else 0.0,
        owner=str(owner) if isinstance(owner, str) and owner.strip() else None,
    )


def read_result(task_dir: Path) -> BgResult | None:
    """Prefer the wrapper's real result over anything the host synthesized."""
    for name, synthesized in ((RESULT_FILE, False), (SYNTHESIZED_RESULT_FILE, True)):
        payload = _load_json(task_dir / name)
        if payload is None:
            continue
        exit_code = payload.get("exit_code")
        ended_at = payload.get("ended_at")
        return BgResult(
            exit_code=int(exit_code) if isinstance(exit_code, int | float) else None,
            ended_at=float(ended_at) if isinstance(ended_at, int | float) else 0.0,
            run_nonce=str(payload.get("run_nonce") or ""),
            signal_forwarded=bool(payload.get("signal_forwarded")),
            synthesized=synthesized,
            synthesized_reason=str(payload.get("synthesized_reason") or ""),
            synthesized_status=str(payload.get("synthesized_status") or ""),
        )
    return None


def read_stop_request(task_dir: Path) -> StopRequest | None:
    payload = _load_json(task_dir / STOP_REQUEST_FILE)
    if payload is None:
        return None
    raw_reason = str(payload.get("reason") or "").strip()
    try:
        reason = StopReason(raw_reason)
    except ValueError:
        reason = StopReason.USER_STOP
    requested_at = payload.get("requested_at")
    return StopRequest(
        reason=reason,
        requested_at=float(requested_at) if isinstance(requested_at, int | float) else 0.0,
    )


def read_pgid(task_dir: Path) -> int | None:
    try:
        raw = (task_dir / PGID_FILE).read_text(encoding="utf-8").strip()
    except (FileNotFoundError, NotADirectoryError, OSError):
        return None
    try:
        value = int(raw)
    except ValueError:
        return None
    return value if value > 0 else None


def is_notified(task_dir: Path) -> bool:
    return (task_dir / NOTIFIED_FILE).exists()


def classify_result(
    result: BgResult,
    stop_request: StopRequest | None,
) -> tuple[BgStatus, FailureReason | None]:
    """Map a terminal result onto a status.

    Deliberate choices, documented in the design so they are not "fixed" later:

    * ``exit_code == 0`` always wins. A command that trapped SIGTERM and exited
      cleanly succeeded, even though we asked it to stop.
    * We never try to recover the terminating signal from ``128 + N``:
      ``sh -c 'exit 143'`` and death by SIGTERM are indistinguishable there.
    """
    if result.exit_code == 0:
        return BgStatus.SUCCEEDED, None
    if result.synthesized:
        # The host inferred this, and recorded which verdict it reached. Trust
        # that over re-deriving: a decided `failed` must not become `lost` just
        # because it is being read again later.
        if result.synthesized_status:
            try:
                status = BgStatus(result.synthesized_status)
            except ValueError:
                status = None
            if status is BgStatus.FAILED:
                return status, FailureReason.START_FAILED
            if status is not None and status in TERMINAL_STATUSES:
                return status, None
        if stop_request is not None:
            if stop_request.reason is StopReason.LOG_BUDGET:
                return BgStatus.FAILED, FailureReason.LOG_BUDGET_EXCEEDED
            return BgStatus.CANCELLED, None
        return BgStatus.LOST, None
    if result.signal_forwarded and stop_request is not None:
        if stop_request.reason is StopReason.LOG_BUDGET:
            # An automatic resource kill is not a user cancellation. The agent
            # needs to see why, so it can shrink the command's output instead of
            # assuming someone pressed stop.
            return BgStatus.FAILED, FailureReason.LOG_BUDGET_EXCEEDED
        return BgStatus.CANCELLED, None
    return BgStatus.FAILED, None


def derive_status(
    task_dir: Path,
    *,
    meta: BgMeta,
    probe: Probe,
    now: float,
    start_grace_seconds: float = START_GRACE_SECONDS,
) -> BgSnapshot:
    """Derive one task's status from its directory plus a liveness probe.

    Pure: no IO beyond reading ``task_dir``, no clock access, no Docker.
    """
    stop_request = read_stop_request(task_dir)
    result = read_result(task_dir)
    if result is not None:
        status, failure_reason = classify_result(result, stop_request)
        return BgSnapshot(
            meta=meta,
            status=status,
            exit_code=result.exit_code,
            failure_reason=failure_reason,
            result=result,
            stop_request=stop_request,
        )

    pgid = read_pgid(task_dir)
    if pgid is None:
        if now - meta.created_at < start_grace_seconds:
            return BgSnapshot(meta=meta, status=BgStatus.STARTING, stop_request=stop_request)
        return BgSnapshot(
            meta=meta,
            status=BgStatus.FAILED,
            failure_reason=FailureReason.START_FAILED,
            stop_request=stop_request,
        )

    if probe is Probe.UNKNOWN:
        # Cannot tell. Hold the last known live status rather than inventing a
        # terminal one; the caller retries on the next sweep.
        status = BgStatus.CANCELLING if stop_request is not None else BgStatus.RUNNING
        return BgSnapshot(meta=meta, status=status, stop_request=stop_request)

    if probe is Probe.MATCH:
        status = BgStatus.CANCELLING if stop_request is not None else BgStatus.RUNNING
        return BgSnapshot(meta=meta, status=status, stop_request=stop_request)

    # MISMATCH: the wrapper is gone. Callers re-read the result file once before
    # trusting this, which closes the "exited but rename not yet observed" gap.
    status = BgStatus.CANCELLED if stop_request is not None else BgStatus.LOST
    return BgSnapshot(meta=meta, status=status, stop_request=stop_request)


def build_synthesized_result(
    *,
    reason: str,
    ended_at: float,
    run_nonce: str = "",
    exit_code: int | None = None,
    status: str = "",
) -> dict[str, Any]:
    return {
        "run_nonce": run_nonce,
        "exit_code": exit_code,
        "ended_at": ended_at,
        "signal_forwarded": False,
        "synthesized": True,
        "synthesized_reason": reason,
        "synthesized_status": status,
    }


def identity_pattern(meta: BgMeta) -> str:
    """Substring that must appear in the pgid leader's cmdline.

    The wrapper is started as ``<wrapper> <bg_id> <run_nonce> <cwd>`` and never
    execs another program, so its cmdline keeps both values for its whole life.
    A 128-bit nonce makes an accidental match after PID reuse impossible in
    practice.
    """
    return f"{meta.id} {meta.run_nonce}" if meta.run_nonce else meta.id
