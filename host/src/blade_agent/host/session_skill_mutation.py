"""Cross-process locking for one session Skill tree mutation."""

from __future__ import annotations

import contextlib
import errno
import math
import os
import threading
import time
import weakref
from collections.abc import Iterator
from pathlib import Path

if os.name == "nt":
    import msvcrt
else:
    import fcntl

DEFAULT_SESSION_SKILL_MUTATION_TIMEOUT = 30.0
_POLL_INTERVAL = 0.05


class SessionSkillMutationLockError(RuntimeError):
    """The session Skill mutation lock could not be acquired or released."""


class SessionSkillMutationLockTimeout(SessionSkillMutationLockError):
    """Another mutation held the session Skill lock beyond the deadline."""


class _ProcessLockState:
    def __init__(self) -> None:
        self.thread_lock = threading.RLock()
        self.owner_thread_id: int | None = None
        self.depth = 0
        self.fd: int | None = None


_states_guard = threading.Lock()
_states: weakref.WeakValueDictionary[Path, _ProcessLockState] = (
    weakref.WeakValueDictionary()
)


def _state_for(lock_path: Path) -> _ProcessLockState:
    with _states_guard:
        state = _states.get(lock_path)
        if state is None:
            state = _ProcessLockState()
            _states[lock_path] = state
        return state


class SessionSkillMutationCoordinator:
    """Serialize mutations per Skill root across threads and worker processes.

    The same thread may nest the lock. Other roots use independent lock files and
    independent in-process locks, so unrelated sessions never serialize globally.
    """

    @staticmethod
    def lock_path(skill_root: Path) -> Path:
        root = Path(os.path.abspath(os.fspath(skill_root)))
        return root.with_name(f".{root.name}.mutation.lock")

    @contextlib.contextmanager
    def lock(
        self,
        skill_root: Path,
        *,
        timeout: float = DEFAULT_SESSION_SKILL_MUTATION_TIMEOUT,
    ) -> Iterator[None]:
        if timeout < 0 or not math.isfinite(timeout):
            raise ValueError(
                "session Skill mutation lock timeout must be finite and non-negative"
            )

        lock_path = self.lock_path(skill_root)
        state = _state_for(lock_path)
        started = time.monotonic()
        if not state.thread_lock.acquire(timeout=timeout):
            raise SessionSkillMutationLockTimeout(
                f"timed out after {timeout:g}s waiting for session Skill mutation lock: "
                f"{skill_root}"
            )

        thread_id = threading.get_ident()
        try:
            if state.owner_thread_id == thread_id:
                state.depth += 1
                try:
                    yield
                finally:
                    state.depth -= 1
                return

            remaining = max(0.0, timeout - (time.monotonic() - started))
            fd = self._acquire_file_lock(lock_path, skill_root, remaining, timeout)
            state.owner_thread_id = thread_id
            state.depth = 1
            state.fd = fd
            try:
                yield
            finally:
                state.depth = 0
                state.owner_thread_id = None
                state.fd = None
                self._release_file_lock(fd, lock_path)
        finally:
            state.thread_lock.release()

    @staticmethod
    def _acquire_file_lock(
        lock_path: Path,
        skill_root: Path,
        remaining: float,
        configured_timeout: float,
    ) -> int:
        try:
            lock_path.parent.mkdir(parents=True, exist_ok=True)
            flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0)
            flags |= getattr(os, "O_BINARY", 0)
            fd = os.open(lock_path, flags, 0o600)
            if os.name == "nt" and os.fstat(fd).st_size == 0:
                os.write(fd, b"\0")
        except OSError as exc:
            raise SessionSkillMutationLockError(
                f"failed to open session Skill mutation lock {lock_path}: {exc}"
            ) from exc

        deadline = time.monotonic() + remaining
        try:
            while True:
                try:
                    SessionSkillMutationCoordinator._try_file_lock(fd)
                    return fd
                except OSError as exc:
                    if exc.errno not in {
                        errno.EACCES,
                        errno.EAGAIN,
                        getattr(errno, "EDEADLK", errno.EACCES),
                    }:
                        raise SessionSkillMutationLockError(
                            f"failed to acquire session Skill mutation lock "
                            f"{lock_path}: {exc}"
                        ) from exc
                    if time.monotonic() >= deadline:
                        raise SessionSkillMutationLockTimeout(
                            f"timed out after {configured_timeout:g}s waiting for "
                            f"session Skill mutation lock: {skill_root}"
                        ) from exc
                    time.sleep(min(_POLL_INTERVAL, max(0.0, deadline - time.monotonic())))
        except BaseException:
            os.close(fd)
            raise

    @staticmethod
    def _release_file_lock(fd: int, lock_path: Path) -> None:
        try:
            SessionSkillMutationCoordinator._unlock_file(fd)
        except OSError as exc:
            raise SessionSkillMutationLockError(
                f"failed to release session Skill mutation lock {lock_path}: {exc}"
            ) from exc
        finally:
            os.close(fd)

    @staticmethod
    def _try_file_lock(fd: int) -> None:
        if os.name == "nt":
            os.lseek(fd, 0, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
            return
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)

    @staticmethod
    def _unlock_file(fd: int) -> None:
        if os.name == "nt":
            os.lseek(fd, 0, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
            return
        fcntl.flock(fd, fcntl.LOCK_UN)
