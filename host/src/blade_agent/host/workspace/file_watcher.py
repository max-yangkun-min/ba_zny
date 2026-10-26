"""Polling workspace file watcher."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Iterator
from fnmatch import fnmatch
import logging
from pathlib import Path

logger = logging.getLogger(__name__)

HIDDEN_DIRS = frozenset({
    "__pycache__",
})

PRUNE_DIRS = frozenset({
    ".venv",
    "venv",
    "node_modules",
    ".git",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".next",
    ".nuxt",
    ".angular",
    ".cache",
    ".sass-cache",
    "coverage",
    ".nyc_output",
    "vendor",
})

SEARCH_PRUNE_DIRS = frozenset({"dist", "build"})

SKIP_FILE_PATTERNS = frozenset({
    ".DS_Store",
    "Thumbs.db",
    "*.pyc",
    "*.pyo",
    "*.pyd",
    "*.so",
})


def iter_visible_files(dir_path: Path) -> Iterator[str]:
    """Yield visible regular files as POSIX paths relative to ``dir_path``."""
    if not dir_path.is_dir() or dir_path.is_symlink():
        return
    try:
        for root, dirs, files in dir_path.walk(follow_symlinks=False):
            visible_dirs: list[str] = []
            for dirname in dirs:
                if (
                    dirname == ".ui"
                    or dirname.startswith(".")
                    or dirname in HIDDEN_DIRS
                ):
                    continue
                visible_dirs.append(dirname)
            dirs[:] = [
                dirname
                for dirname in visible_dirs
                if dirname not in PRUNE_DIRS | SEARCH_PRUNE_DIRS
            ]
            for filename in files:
                if filename.startswith(".") or any(
                    fnmatch(filename, pattern) for pattern in SKIP_FILE_PATTERNS
                ):
                    continue
                path = root / filename
                try:
                    if path.is_symlink() or not path.is_file():
                        continue
                    yield path.relative_to(dir_path).as_posix()
                except (OSError, PermissionError, ValueError):
                    continue
    except (OSError, PermissionError):
        return


MAX_REPORTED_CHANGES = 100


def changed_snapshot_paths(
    previous: dict[str, int],
    current: dict[str, int],
) -> list[str] | None:
    """Paths added, removed or modified between two snapshots.

    Directory entries keep their trailing ``/``; a changed directory means its
    listing changed.  Returns None when there are more than
    ``MAX_REPORTED_CHANGES``.
    """
    changed = [path for path, mtime in current.items() if previous.get(path) != mtime]
    changed.extend(path for path in previous if path not in current)
    if len(changed) > MAX_REPORTED_CHANGES:
        return None
    return sorted(changed)


class FileWatcher:
    """Poll a workspace and call ``on_change`` when its visible file tree changes.

    ``on_change`` receives the changed paths (relative to the workspace), or
    None when there were too many to list.
    """

    POLL_INTERVAL_SECONDS = 5.0

    def __init__(
        self,
        session_id: str,
        workspace_path: Path,
        on_change: Callable[[str, list[str] | None], Awaitable[None]],
        *,
        poll_interval: float | None = None,
        offload_root_probe: bool = False,
    ) -> None:
        self.session_id = session_id
        self.workspace_path = workspace_path
        self.on_change = on_change
        self.poll_interval = poll_interval if poll_interval is not None else self.POLL_INTERVAL_SECONDS
        self._task: asyncio.Task | None = None
        self._last_snapshot: dict[str, int] | None = None
        self._running = False
        self._offload_root_probe = offload_root_probe

    async def start(self) -> None:
        """Start monitoring as background task."""
        if self._task is not None:
            return

        # Direct callers retain the empty-workspace fast path even when the
        # default executor is busy. Server subscriptions opt out of any sync IO.
        empty = (await asyncio.to_thread(self._visible_root_is_empty, self.workspace_path)
                 if self._offload_root_probe
                 else self._visible_root_is_empty(self.workspace_path))
        if empty:
            self._last_snapshot = {}
        else:
            self._last_snapshot = await asyncio.to_thread(
                self._take_snapshot,
                self.workspace_path,
            )
        self._running = True
        self._task = asyncio.create_task(self._monitor_loop())
        logger.info(
            "Started FileWatcher for session %s at %s",
            self.session_id,
            self.workspace_path,
        )

    async def stop(self) -> None:
        """Stop monitoring and wait for task to complete."""
        if self._task is None:
            return

        self._running = False
        task = self._task
        self._task = None
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
        logger.info("Stopped FileWatcher for session %s", self.session_id)

    async def _monitor_loop(self) -> None:
        """Main monitoring loop with exception handling."""
        try:
            while self._running:
                await asyncio.sleep(self.poll_interval)

                if not self._running:
                    break

                await self._check_for_changes()

        except asyncio.CancelledError:
            logger.debug("FileWatcher task cancelled for session %s", self.session_id)
        except Exception:
            logger.exception("FileWatcher error in session %s", self.session_id)

    async def _check_for_changes(self) -> None:
        """Take snapshot and compare with previous."""
        try:
            previous = self._last_snapshot
            current_snapshot, changed_paths = await asyncio.to_thread(
                self._scan_changes, self.workspace_path, previous
            )

            if previous is None:
                self._last_snapshot = current_snapshot
                return

            if changed_paths != []:
                logger.info(
                    "Workspace changes detected for session %s",
                    self.session_id,
                )
                await self.on_change(self.session_id, changed_paths)

            self._last_snapshot = current_snapshot

        except Exception:
            logger.exception(
                "Error checking changes for session %s",
                self.session_id,
            )

    @classmethod
    def _scan_changes(
        cls,
        dir_path: Path,
        previous: dict[str, int] | None,
    ) -> tuple[dict[str, int], list[str] | None]:
        current = cls._take_snapshot(dir_path)
        if previous is None:
            return current, []
        return current, changed_snapshot_paths(previous, current)

    @staticmethod
    def _visible_root_is_empty(dir_path: Path) -> bool:
        """Return true when a full snapshot is provably empty from root entries."""
        try:
            for entry in dir_path.iterdir():
                name = entry.name
                if name == ".ui":
                    return False
                if name.startswith("."):
                    continue
                if entry.is_dir():
                    return False
                if any(fnmatch(name, pattern) for pattern in SKIP_FILE_PATTERNS):
                    continue
                return False
        except (OSError, PermissionError):
            return False
        return True

    @staticmethod
    def _take_snapshot(dir_path: Path) -> dict[str, int]:
        """Create a relative path -> mtime snapshot for visible directories and files."""
        snapshot: dict[str, int] = {}

        try:
            for root, dirs, files in dir_path.walk():
                visible_dirs: list[str] = []
                for dirname in dirs:
                    if dirname == ".ui":
                        visible_dirs.append(dirname)
                        continue
                    if dirname.startswith(".") or dirname in HIDDEN_DIRS:
                        continue
                    visible_dirs.append(dirname)
                    if dirname in PRUNE_DIRS:
                        child_dir = root / dirname
                        try:
                            rel_child = child_dir.relative_to(dir_path).as_posix()
                            snapshot[f"{rel_child}/"] = child_dir.stat().st_mtime_ns
                        except (OSError, PermissionError):
                            continue
                dirs[:] = [d for d in visible_dirs if d not in PRUNE_DIRS]
                if root != dir_path:
                    try:
                        rel_dir = root.relative_to(dir_path).as_posix()
                        snapshot[f"{rel_dir}/"] = root.stat().st_mtime_ns
                    except (OSError, PermissionError):
                        continue

                for file in files:
                    if file.startswith("."):
                        continue
                    if any(fnmatch(file, pattern) for pattern in SKIP_FILE_PATTERNS):
                        continue

                    file_path = root / file
                    try:
                        rel_path = str(file_path.relative_to(dir_path))
                        snapshot[rel_path] = file_path.stat().st_mtime_ns
                    except (OSError, PermissionError):
                        continue

        except (OSError, PermissionError):
            pass

        return snapshot
