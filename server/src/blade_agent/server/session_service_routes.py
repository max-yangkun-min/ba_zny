"""Session-to-Blade-Agent service routing for direct multi-instance deployments."""

from __future__ import annotations

import logging
import os
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlparse

from sqlalchemy.orm import Session, sessionmaker

from blade_agent.host import db
from blade_agent.host.db_models import SessionServiceRoute

logger = logging.getLogger(__name__)

_SESSION_PATH_RES = (
    re.compile(r"^/api/sessions/([^/?#]+)(?:/|$)"),
    re.compile(r"^/api/browser-extension/sessions/([^/?#]+)(?:/|$)"),
)


@dataclass(frozen=True, slots=True)
class SessionRouteTarget:
    session_id: str
    service_url: str


def current_service_url_from_env() -> str | None:
    """Return this BA service URL from env, or None when routing is disabled."""

    explicit = os.environ.get("BLADE_AGENT_SERVICE_URL", "").strip()
    if explicit:
        return _normalize_service_url(explicit)
    return None


def extract_session_id_from_path(path: str) -> str | None:
    for pattern in _SESSION_PATH_RES:
        match = pattern.match(path)
        if match is None:
            continue
        session_id = match.group(1).strip()
        return session_id or None
    return None


class SessionServiceRouteStore:
    def __init__(self, db_path: str | Path) -> None:
        self._sessionmaker: sessionmaker[Session] = db.get_sessionmaker(db_path)

    def bind(self, session_id: str, service_url: str) -> None:
        service_url = _normalize_service_url(service_url)
        now = datetime.now(timezone.utc).isoformat()
        with self._sessionmaker() as session:
            insert = db.dialect_insert(session)(SessionServiceRoute).values(
                session_id=session_id,
                service_url=service_url,
                created_at=now,
                updated_at=now,
            )
            stmt = insert.on_conflict_do_update(
                index_elements=["session_id"],
                set_={"service_url": service_url, "updated_at": now},
            )
            session.execute(stmt)
            session.commit()

    def target_for_session(self, session_id: str) -> SessionRouteTarget | None:
        with self._sessionmaker() as session:
            row = session.get(SessionServiceRoute, session_id)
            if row is None:
                return None
            return SessionRouteTarget(
                session_id=str(row.session_id),
                service_url=str(row.service_url),
            )


def _normalize_service_url(value: str) -> str:
    raw = value.strip().rstrip("/")
    if not raw:
        raise ValueError("service url is empty")
    if "://" not in raw:
        raw = f"http://{raw}"
    parsed = urlparse(raw)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise ValueError(f"invalid service url: {value!r}")
    return raw
