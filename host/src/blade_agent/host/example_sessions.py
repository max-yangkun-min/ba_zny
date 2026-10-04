"""Example session auto import orchestration."""

from __future__ import annotations

import logging
import os
from datetime import datetime, timezone
from pathlib import Path
from typing import Protocol
from urllib.parse import quote

from blade_agent.host.sessions.mcp_sources import private_file_lock

logger = logging.getLogger(__name__)

EXAMPLES_IMPORTED_AT_KEY = "examples_imported_at"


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

    with private_file_lock(
        engine._workspace / ".locks", f"examples-{quote(user_id, safe='')}.lock"
    ):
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
