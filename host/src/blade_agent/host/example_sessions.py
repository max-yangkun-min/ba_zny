"""Example session auto import orchestration."""

from __future__ import annotations

import logging
import os
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Protocol

logger = logging.getLogger(__name__)

EXAMPLES_IMPORTED_AT_KEY = "examples_imported_at"
_import_locks_guard = threading.Lock()
_import_locks: dict[str, "_ImportLockState"] = {}


class _ImportLockState:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.users = 0


class UserPreferenceStore(Protocol):
    def get_preference(self, user_id: str, key: str) -> str | None: ...

    def set_preference(self, user_id: str, key: str, value: str) -> None: ...


class ImportSessionZip(Protocol):
    def __call__(
        self,
        engine: object,
        zip_path: Path,
        *,
        user_id: str,
        name: str | None = None,
    ) -> dict[str, str]: ...


def parse_example_paths(env_value: str | None) -> list[Path]:
    if not env_value:
        return []
    return [Path(part).expanduser() for part in env_value.split(os.pathsep) if part.strip()]


def ensure_user_examples_imported(
    *,
    user_id: str,
    engine: object,
    user_db: UserPreferenceStore,
    env_value: str | None = None,
    import_session_zip: ImportSessionZip,
) -> None:
    paths = parse_example_paths(
        os.environ.get("BLADE_EXAMPLE_SESSION_PATHS") if env_value is None else env_value
    )
    if not paths:
        return

    with _user_import_lock(user_id):
        if user_db.get_preference(user_id, EXAMPLES_IMPORTED_AT_KEY):
            return

        _import_examples(
            user_id=user_id,
            engine=engine,
            paths=paths,
            import_session_zip=import_session_zip,
        )

        user_db.set_preference(
            user_id,
            EXAMPLES_IMPORTED_AT_KEY,
            datetime.now(timezone.utc).isoformat(),
        )


@contextmanager
def _user_import_lock(user_id: str) -> Iterator[None]:
    with _import_locks_guard:
        state = _import_locks.get(user_id)
        if state is None:
            state = _ImportLockState()
            _import_locks[user_id] = state
        state.users += 1

    state.lock.acquire()
    try:
        yield
    finally:
        state.lock.release()
        with _import_locks_guard:
            state.users -= 1
            if state.users == 0 and _import_locks.get(user_id) is state:
                del _import_locks[user_id]


def _import_examples(
    *,
    user_id: str,
    engine: object,
    paths: list[Path],
    import_session_zip: ImportSessionZip,
) -> None:
    for path in paths:
        if not path.is_file():
            logger.warning("example session zip not found: %s", path)
            continue
        try:
            result = import_session_zip(engine, path, user_id=user_id)
            session_id = result.get("session_id")
            if session_id:
                session = engine.get_session(session_id)
                if session is not None and not (session.intent or "").strip():
                    engine.rename_session(session_id, path.stem)
                engine.set_session_example(session_id, True)
                engine.set_session_pinned(session_id, True)
        except Exception as exc:
            logger.warning("failed to import example session %s: %s", path, exc)
