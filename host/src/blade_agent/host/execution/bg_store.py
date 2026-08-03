"""All reads and writes of the background control directory.

Split out of the registry so exactly one module touches these files. The
registry previously did IO, caching, budgets, the stop protocol, polling and
retention at once, and its correctness depended on the order in which those
happened to call each other.

Invariant: every terminal verdict the host reaches is persisted here before it
is reported. Anything the host concludes but does not write down is lost on
restart, and a state that changes across a restart is exactly what the redesign
set out to eliminate.
"""

from __future__ import annotations

import logging
import shutil
from collections.abc import Iterator
from pathlib import Path

from . import bg_state as bg
from .bg_state import BgMeta, BgResult, BgSnapshot, Probe, StopReason, StopRequest

logger = logging.getLogger(__name__)

#: Upper bound on a single tail read, whatever the caller asks for.
MAX_TAIL_BYTES = 1 << 20


class BgStore:
    """Control-directory access for one session's background tasks."""

    def __init__(self, root: Path) -> None:
        self._root = Path(root)

    @property
    def root(self) -> Path:
        return self._root

    def task_dir(self, task_id: str) -> Path:
        return self._root / task_id

    def log_path(self, task_id: str) -> Path:
        return self.task_dir(task_id) / bg.LOG_FILE

    # --- enumeration ---------------------------------------------------------

    def task_ids(self) -> list[str]:
        if not self._root.is_dir():
            return []
        try:
            return sorted(
                entry.name
                for entry in self._root.iterdir()
                if entry.is_dir() and not entry.name.startswith(".")
            )
        except OSError:
            return []

    def iter_meta(self) -> Iterator[tuple[str, BgMeta]]:
        """Yield only task directories that parse. Corrupt ones are skipped.

        A half-written directory must not abort recovery for the whole session.
        """
        for task_id in self.task_ids():
            meta = bg.read_meta(self.task_dir(task_id))
            if meta is None:
                logger.debug("skipping unreadable background task dir: %s", task_id)
                continue
            yield task_id, meta

    # --- reads ---------------------------------------------------------------

    def read_meta(self, task_id: str) -> BgMeta | None:
        return bg.read_meta(self.task_dir(task_id))

    def read_result(self, task_id: str) -> BgResult | None:
        return bg.read_result(self.task_dir(task_id))

    def read_stop_request(self, task_id: str) -> StopRequest | None:
        return bg.read_stop_request(self.task_dir(task_id))

    def read_pgid(self, task_id: str) -> int | None:
        return bg.read_pgid(self.task_dir(task_id))

    def is_notified(self, task_id: str) -> bool:
        return bg.is_notified(self.task_dir(task_id))

    def log_tail(self, task_id: str, lines: int) -> list[str]:
        """Last ``lines`` lines, reading a bounded window from the end.

        Never load the whole file: the container log budget is gigabytes, and
        this runs for every list response and completion callback. Reading it
        all just to show five lines would let one noisy task take the server
        down with it.
        """
        if lines <= 0:
            return []
        window = min(max(lines, 1) * 4096, MAX_TAIL_BYTES)
        path = self.log_path(task_id)
        try:
            size = path.stat().st_size
            with path.open("rb") as handle:
                if size > window:
                    handle.seek(size - window)
                    handle.readline()  # drop the partial first line
                chunk = handle.read(window)
        except (FileNotFoundError, NotADirectoryError, OSError):
            return []
        text = chunk.decode("utf-8", errors="replace").replace("\r\n", "\n")
        return text.splitlines()[-lines:]

    def log_line_count(self, task_id: str) -> int:
        """Count lines by streaming, so memory stays flat regardless of size."""
        try:
            with self.log_path(task_id).open("rb") as handle:
                return sum(chunk.count(b"\n") for chunk in iter(lambda: handle.read(1 << 20), b""))
        except (FileNotFoundError, NotADirectoryError, OSError):
            return 0

    def read_log(self, task_id: str, *, tail: int | None = None) -> str:
        """Full or tailed log for an explicit detail request."""
        if tail is not None:
            return "\n".join(self.log_tail(task_id, tail))
        try:
            content = self.log_path(task_id).read_text(encoding="utf-8", errors="replace")
        except (FileNotFoundError, NotADirectoryError, OSError):
            return ""
        # Joined from lines so the return value matches the tailed form and has
        # no trailing newline either way.
        return "\n".join(content.replace("\r\n", "\n").splitlines())

    def log_size(self, task_id: str) -> int:
        try:
            return self.log_path(task_id).stat().st_size
        except (FileNotFoundError, NotADirectoryError, OSError):
            return 0

    def snapshot(self, task_id: str, probe: Probe, *, now: float) -> BgSnapshot | None:
        meta = self.read_meta(task_id)
        if meta is None:
            return None
        task_dir = self.task_dir(task_id)
        snapshot = bg.derive_status(task_dir, meta=meta, probe=probe, now=now)
        if probe is Probe.MISMATCH and snapshot.result is None:
            # The wrapper renames result.json before exiting, so a process we
            # just found missing may have published in the gap between the two
            # reads. One re-read closes it; without this the task would be
            # declared lost while its real result sits on disk.
            snapshot = bg.derive_status(task_dir, meta=meta, probe=probe, now=now)
        return snapshot

    # --- writes --------------------------------------------------------------

    def create_task(
        self,
        task_id: str,
        *,
        command: str,
        description: str,
        cwd: str,
        run_nonce: str,
        owner: str | None,
        log_path: str,
        now: float,
    ) -> None:
        task_dir = self.task_dir(task_id)
        if task_dir.exists():
            shutil.rmtree(task_dir)
        task_dir.mkdir(parents=True, exist_ok=True)
        (task_dir / "artifacts").mkdir(exist_ok=True)
        bg.atomic_write_text(task_dir / bg.CMD_FILE, command)
        (task_dir / bg.CMD_FILE).chmod(0o700)
        bg.atomic_write_json(
            task_dir / bg.META_FILE,
            {
                "id": task_id,
                "command": command,
                "description": description,
                "cwd": cwd,
                "run_nonce": run_nonce,
                "owner": owner,
                "log_path": log_path,
                "created_at": now,
            },
        )

    def request_stop(self, task_id: str, reason: StopReason, *, now: float) -> None:
        """Record why we are stopping, before any signal goes out.

        Escalating to KILL takes the wrapper down with its child, so no
        result.json is ever written. This file is then the only evidence that
        the task was cancelled rather than lost.
        """
        task_dir = self.task_dir(task_id)
        if not task_dir.is_dir():
            return
        if bg.read_stop_request(task_dir) is not None:
            return
        bg.atomic_write_json(
            task_dir / bg.STOP_REQUEST_FILE,
            {"reason": str(reason), "requested_at": now},
        )

    def synthesize_terminal(
        self, task_id: str, *, reason: str, now: float, status: str = ""
    ) -> bool:
        """Persist a terminal verdict the host reached itself.

        Written to a separate filename from the wrapper's `result.json`, so the
        two writers never contend and no compare-and-swap is needed. Reads
        prefer the real result, which means a late wrapper write correctly
        supersedes a synthesized `lost`.
        """
        task_dir = self.task_dir(task_id)
        if not task_dir.is_dir():
            return False
        if bg.read_result(task_dir) is not None:
            return False
        meta = bg.read_meta(task_dir)
        bg.atomic_write_json(
            task_dir / bg.SYNTHESIZED_RESULT_FILE,
            bg.build_synthesized_result(
                reason=reason,
                ended_at=now,
                run_nonce=meta.run_nonce if meta else "",
                status=status,
            ),
        )
        return True

    def unmark_notified(self, task_id: str) -> None:
        """Release a claim whose notification never reached the history."""
        try:
            (self.task_dir(task_id) / bg.NOTIFIED_FILE).unlink()
        except (FileNotFoundError, NotADirectoryError, OSError):
            return

    def mark_notified(self, task_id: str, *, now: float) -> None:
        task_dir = self.task_dir(task_id)
        if not task_dir.is_dir():
            return
        bg.atomic_write_json(task_dir / bg.NOTIFIED_FILE, {"notified_at": now})

    def remove_task(self, task_id: str) -> None:
        try:
            shutil.rmtree(self.task_dir(task_id))
        except (FileNotFoundError, NotADirectoryError):
            return
        except OSError:
            logger.debug("failed to remove background task dir %s", task_id, exc_info=True)


__all__ = ["BgStore"]
