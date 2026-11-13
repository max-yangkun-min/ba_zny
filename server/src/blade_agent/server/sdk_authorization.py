"""Persistent one-time credentials for browser SDK authorization."""

from __future__ import annotations

import hashlib
import secrets
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path

import sqlalchemy as sa
from sqlalchemy.orm import Session

from . import db
from .db_models import SdkAuthorizationToken

CONFIRMATION_KIND = "confirmation"
AUTHORIZATION_CODE_KIND = "authorization_code"
ANDROID_CONFIRMATION_KIND = "android_confirmation"
ANDROID_CODE_KIND = "android_authorization_code"
DESKTOP_CONFIRMATION_KIND = "desktop_confirmation"
DESKTOP_CODE_KIND = "desktop_authorization_code"
DEFAULT_TTL_SECONDS = 5 * 60
_CLEANUP_BATCH_SIZE = 100


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _hash(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class ConsumedAuthorizationToken:
    user_id: str
    client_origin: str


class SdkAuthorizationStore:
    """SQLite/PostgreSQL compatible store with atomic one-time consumption."""

    def __init__(self, db_path: Path) -> None:
        self._sessionmaker = db.get_sessionmaker(db_path)

    def _session(self) -> Session:
        return self._sessionmaker()

    def create(
        self,
        *,
        kind: str,
        user_id: str,
        client_origin: str,
        state: str,
        ttl_seconds: int = DEFAULT_TTL_SECONDS,
    ) -> str:
        purpose, separator, base_kind = kind.partition(":")
        checked_kind = (
            base_kind if separator and purpose in {"runtime", "backend", "owner"} else kind
        )
        if purpose == "owner" and checked_kind not in {
            ANDROID_CONFIRMATION_KIND, ANDROID_CODE_KIND,
            DESKTOP_CONFIRMATION_KIND, DESKTOP_CODE_KIND,
        }:
            raise ValueError("owner proof requires a native authorization")
        if checked_kind not in {
            CONFIRMATION_KIND,
            AUTHORIZATION_CODE_KIND,
            ANDROID_CONFIRMATION_KIND,
            ANDROID_CODE_KIND,
            DESKTOP_CONFIRMATION_KIND,
            DESKTOP_CODE_KIND,
        }:
            raise ValueError("unsupported sdk authorization token kind")
        now = _now()
        plaintext = secrets.token_urlsafe(32)
        with self._session() as session:
            self._cleanup(session, now)
            session.add(
                SdkAuthorizationToken(
                    token_hash=_hash(plaintext),
                    kind=kind,
                    user_id=user_id,
                    client_origin=client_origin,
                    state_hash=_hash(state),
                    expires_at=(now + timedelta(seconds=ttl_seconds)).isoformat(),
                    consumed_at=None,
                    created_at=now.isoformat(),
                )
            )
            session.commit()
        return plaintext

    def consume(
        self,
        plaintext: str,
        *,
        kind: str,
        client_origin: str,
        state: str,
        user_id: str | None = None,
    ) -> ConsumedAuthorizationToken | None:
        if not plaintext or not state:
            return None
        now = _now()
        token_hash = _hash(plaintext)
        conditions = [
            SdkAuthorizationToken.token_hash == token_hash,
            SdkAuthorizationToken.kind == kind,
            SdkAuthorizationToken.client_origin == client_origin,
            SdkAuthorizationToken.state_hash == _hash(state),
            SdkAuthorizationToken.consumed_at.is_(None),
            SdkAuthorizationToken.expires_at > now.isoformat(),
        ]
        if user_id is not None:
            conditions.append(SdkAuthorizationToken.user_id == user_id)

        with self._session() as session:
            row = session.execute(
                sa.select(
                    SdkAuthorizationToken.user_id,
                    SdkAuthorizationToken.client_origin,
                ).where(*conditions)
            ).first()
            if row is None:
                return None
            result = session.execute(
                sa.update(SdkAuthorizationToken)
                .where(*conditions)
                .values(consumed_at=now.isoformat())
            )
            if db.rowcount(result) != 1:
                session.rollback()
                return None
            session.commit()
            return ConsumedAuthorizationToken(
                user_id=str(row[0]),
                client_origin=str(row[1]),
            )

    @staticmethod
    def _cleanup(session: Session, now: datetime) -> None:
        hashes = session.execute(
            sa.select(SdkAuthorizationToken.token_hash)
            .where(
                sa.or_(
                    SdkAuthorizationToken.expires_at <= now.isoformat(),
                    SdkAuthorizationToken.consumed_at.is_not(None),
                )
            )
            .order_by(SdkAuthorizationToken.created_at.asc())
            .limit(_CLEANUP_BATCH_SIZE)
        ).scalars()
        stale = list(hashes)
        if stale:
            session.execute(
                sa.delete(SdkAuthorizationToken).where(
                    SdkAuthorizationToken.token_hash.in_(stale)
                )
            )
