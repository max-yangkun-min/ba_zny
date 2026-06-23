"""Multica service: system API + local token mapping."""

from __future__ import annotations

from contextlib import contextmanager
import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
import threading
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx
from blade_agent.host.sqlite_utils import connect_sqlite
from fastapi import HTTPException


@dataclass(frozen=True, slots=True)
class MulticaUserTokenRecord:
    user_id: str
    email: str
    name: str
    token: str
    pat_id: str
    token_prefix: str
    token_hash: str
    expires_at: str | None
    last_used_at: str | None
    last_verified_at: str | None
    created_at: str
    updated_at: str


class AgentPlatformService:
    def __init__(self, db_path: Path) -> None:
        self._db_path = db_path
        self._lock = threading.RLock()
        with self._connection() as conn:
            self._ensure_schema(conn)

    @contextmanager
    def _connection(self):
        conn = connect_sqlite(
            self._db_path,
            pragmas=("PRAGMA journal_mode=WAL", "PRAGMA busy_timeout=5000"),
        )
        try:
            yield conn
        finally:
            conn.close()

    def _ensure_schema(self, conn: sqlite3.Connection) -> None:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS multica_user_token_map (
                user_id TEXT PRIMARY KEY,
                email TEXT NOT NULL DEFAULT '',
                name TEXT NOT NULL DEFAULT '',
                token TEXT NOT NULL DEFAULT '',
                pat_id TEXT NOT NULL DEFAULT '',
                token_prefix TEXT NOT NULL DEFAULT '',
                token_hash TEXT NOT NULL DEFAULT '',
                expires_at TEXT,
                last_used_at TEXT,
                last_verified_at TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
            """
        )
        self._ensure_column(conn, "multica_user_token_map", "token_hash", "TEXT NOT NULL DEFAULT ''")
        self._ensure_column(conn, "multica_user_token_map", "last_verified_at", "TEXT")
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_multica_user_token_email "
            "ON multica_user_token_map(email)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_multica_user_token_identity "
            "ON multica_user_token_map(email, name)"
        )
        conn.commit()

    def _ensure_column(self, conn: sqlite3.Connection, table: str, column: str, ddl: str) -> None:
        columns = {
            str(row[1]).strip()
            for row in conn.execute(f"PRAGMA table_info({table})").fetchall()
            if len(row) > 1
        }
        if column in columns:
            return
        conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {ddl}")

    @staticmethod
    def _server_url() -> str:
        value = os.environ.get("MULTICA_SERVER_URL", "").strip()
        if not value:
            raise RuntimeError("MULTICA_SERVER_URL is required")
        return value.rstrip("/")

    def run_command_json(
        self,
        args: list[str],
        *,
        timeout: int = 30,
        user_token: str | None = None,
    ) -> Any:
        if shutil.which("multica") is None:
            raise HTTPException(500, "multica CLI 不可用，请先安装并确保在 PATH 中")
        env = os.environ.copy()
        if user_token and user_token.strip():
            env["MULTICA_TOKEN"] = user_token.strip()
        proc = subprocess.run(
            ["multica", *args],
            capture_output=True,
            text=True,
            check=False,
            timeout=timeout,
            env=env,
        )
        stdout = (proc.stdout or "").strip()
        stderr = (proc.stderr or "").strip()
        if proc.returncode != 0:
            detail = stderr or stdout or f"multica 命令执行失败 (exit={proc.returncode})"
            if "workspace_id" in detail or "server_url" in detail:
                detail = f"{detail}；请先执行 multica setup 或 multica login"
            raise HTTPException(422, detail)
        if not stdout:
            return {}
        try:
            return json.loads(stdout)
        except json.JSONDecodeError as exc:
            raise HTTPException(502, f"multica 输出不是合法 JSON: {stdout[:400]}") from exc

    def run_command(
        self,
        args: list[str],
        *,
        timeout: int = 30,
        user_token: str | None = None,
    ) -> str:
        if shutil.which("multica") is None:
            raise HTTPException(500, "multica CLI 不可用，请先安装并确保在 PATH 中")
        env = os.environ.copy()
        if user_token and user_token.strip():
            env["MULTICA_TOKEN"] = user_token.strip()
        proc = subprocess.run(
            ["multica", *args],
            capture_output=True,
            text=True,
            check=False,
            timeout=timeout,
            env=env,
        )
        stdout = (proc.stdout or "").strip()
        stderr = (proc.stderr or "").strip()
        if proc.returncode != 0:
            detail = stderr or stdout or f"multica 命令执行失败 (exit={proc.returncode})"
            if "workspace_id" in detail or "server_url" in detail:
                detail = f"{detail}；请先执行 multica setup 或 multica login"
            raise HTTPException(422, detail)
        return stdout

    @staticmethod
    def _system_token() -> str:
        value = os.environ.get("MULTICA_SYSTEM_TOKEN", "").strip()
        if not value:
            raise RuntimeError("MULTICA_SYSTEM_TOKEN is required")
        return value

    def list_system_users(self) -> list[dict[str, Any]]:
        url = f"{self._server_url()}/api/system/users"
        token = self._system_token()
        with httpx.Client(timeout=20.0) as client:
            response = client.get(
                url,
                headers={"Authorization": f"Bearer {token}"},
            )
            response.raise_for_status()
            payload = response.json()
        if not isinstance(payload, list):
            return []
        return [item for item in payload if isinstance(item, dict)]

    def create_system_user(
        self,
        *,
        email: str,
        name: str,
        user_id: str | None = None,
    ) -> dict[str, Any]:
        normalized_email = email.strip().lower()
        payload: dict[str, Any] = {
            "email": normalized_email,
            "name": name.strip() or normalized_email,
        }
        if user_id and user_id.strip():
            payload["id"] = user_id.strip()
            payload["user_id"] = user_id.strip()
        url = f"{self._server_url()}/api/system/users"
        token = self._system_token()
        with httpx.Client(timeout=20.0) as client:
            response = client.post(
                url,
                headers={
                    "Authorization": f"Bearer {token}",
                    "Content-Type": "application/json",
                },
                content=json.dumps(payload, ensure_ascii=False),
            )
            if response.status_code >= 400:
                raise RuntimeError(self._response_error_message(response))
            data = response.json()
        if not isinstance(data, dict):
            raise RuntimeError("unexpected platform user response")
        return data

    def _get_cached_by_user_id(self, user_id: str) -> MulticaUserTokenRecord | None:
        with self._lock:
            with self._connection() as conn:
                row = conn.execute(
                    """
                    SELECT user_id, email, name, token, pat_id, token_prefix, expires_at,
                           token_hash, last_used_at, last_verified_at, created_at, updated_at
                    FROM multica_user_token_map
                    WHERE user_id = ?
                    """,
                    (user_id,),
                ).fetchone()
        return self._row_to_record(row)

    def _get_cached_by_email(self, email: str) -> MulticaUserTokenRecord | None:
        with self._lock:
            with self._connection() as conn:
                row = conn.execute(
                    """
                    SELECT user_id, email, name, token, pat_id, token_prefix, expires_at,
                           token_hash, last_used_at, last_verified_at, created_at, updated_at
                    FROM multica_user_token_map
                    WHERE email = ?
                    ORDER BY updated_at DESC
                    LIMIT 1
                    """,
                    (email,),
                ).fetchone()
        return self._row_to_record(row)

    @staticmethod
    def _row_to_record(row: Any) -> MulticaUserTokenRecord | None:
        if row is None:
            return None
        return MulticaUserTokenRecord(
            user_id=str(row[0]),
            email=str(row[1]),
            name=str(row[2]),
            token=str(row[3]),
            pat_id=str(row[4]),
            token_prefix=str(row[5]),
            expires_at=str(row[6]) if row[6] is not None else None,
            token_hash=str(row[7]),
            last_used_at=str(row[8]) if row[8] is not None else None,
            last_verified_at=str(row[9]) if row[9] is not None else None,
            created_at=str(row[10]),
            updated_at=str(row[11]),
        )

    def _save_mapping(
        self,
        *,
        user_id: str,
        email: str,
        name: str,
        token: str,
        pat_id: str,
        token_prefix: str,
        token_hash: str,
        expires_at: str | None,
        last_used_at: str | None,
        last_verified_at: str | None,
    ) -> MulticaUserTokenRecord:
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            with self._connection() as conn:
                existing = conn.execute(
                    """
                    SELECT created_at FROM multica_user_token_map
                    WHERE user_id = ? OR (email = ? AND name = ?)
                    ORDER BY CASE WHEN user_id = ? THEN 0 ELSE 1 END, updated_at DESC
                    LIMIT 1
                    """,
                    (user_id, email, name, user_id),
                ).fetchone()
                created_at = str(existing[0]) if existing else now
                conn.execute(
                    """
                    DELETE FROM multica_user_token_map
                    WHERE user_id != ? AND email = ?
                    """,
                    (user_id, email),
                )
                conn.execute(
                    """
                    INSERT OR REPLACE INTO multica_user_token_map (
                        user_id, email, name, token, pat_id, token_prefix, token_hash, expires_at,
                        last_used_at, last_verified_at, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        user_id,
                        email,
                        name,
                        token,
                        pat_id,
                        token_prefix,
                        token_hash,
                        expires_at,
                        last_used_at,
                        last_verified_at,
                        created_at,
                        now,
                    ),
                )
                conn.commit()
        return MulticaUserTokenRecord(
            user_id=user_id,
            email=email,
            name=name,
            token=token,
            pat_id=pat_id,
            token_prefix=token_prefix,
            token_hash=token_hash,
            expires_at=expires_at,
            last_used_at=last_used_at,
            last_verified_at=last_verified_at,
            created_at=created_at,
            updated_at=now,
        )

    @staticmethod
    def _sha256_hex(token: str) -> str:
        return hashlib.sha256(token.encode("utf-8")).hexdigest()

    @staticmethod
    def _normalize_hash(value: str) -> str:
        text = value.strip().lower()
        if " " in text:
            text = text.split(" ", 1)[0]
        if text.startswith("sha256:"):
            text = text.removeprefix("sha256:")
        return text

    @staticmethod
    def _extract_token_hash(payload: dict[str, Any]) -> str:
        for key in ("token_hash", "hash", "sha256", "token_sha256"):
            raw = payload.get(key)
            if isinstance(raw, str) and raw.strip():
                return AgentPlatformService._normalize_hash(raw)
        return ""

    @staticmethod
    def _extract_token_hashes(payload: dict[str, Any]) -> set[str]:
        raw = payload.get("token_hashes")
        if not isinstance(raw, list):
            return set()
        return {
            AgentPlatformService._normalize_hash(value)
            for value in raw
            if isinstance(value, str) and value.strip()
        }

    @staticmethod
    def _system_user_email(payload: dict[str, Any]) -> str:
        return str(payload.get("email") or "").strip().lower()

    @staticmethod
    def _system_user_id(payload: dict[str, Any]) -> str:
        return str(payload.get("id") or payload.get("user_id") or "").strip()

    def _local_token_hash_candidates(self, record: MulticaUserTokenRecord) -> set[str]:
        candidates = {self._sha256_hex(record.token)}
        if record.token_hash:
            candidates.add(self._normalize_hash(record.token_hash))
        return {item for item in candidates if item}

    def _find_system_user(
        self,
        *,
        email: str | None = None,
        user_id: str | None = None,
    ) -> dict[str, Any] | None:
        normalized_email = (email or "").strip().lower()
        normalized_user_id = (user_id or "").strip()
        for user in self.list_system_users():
            if normalized_email and self._system_user_email(user) == normalized_email:
                return user
            if normalized_user_id and self._system_user_id(user) == normalized_user_id:
                return user
        return None

    @staticmethod
    def _response_error_message(response: httpx.Response) -> str:
        try:
            payload = response.json()
        except json.JSONDecodeError:
            return response.text.strip() or response.reason_phrase
        if isinstance(payload, dict):
            for key in ("error", "detail", "message"):
                value = payload.get(key)
                if isinstance(value, str) and value.strip():
                    return value.strip()
        return response.text.strip() or response.reason_phrase

    def _create_or_reuse_bladeai_pat(
        self,
        *,
        email: str | None = None,
        name: str | None = None,
    ) -> dict[str, Any]:
        normalized_email = (email or "").strip().lower()
        if not normalized_email:
            raise RuntimeError("email is required")
        payload: dict[str, Any] = {
            "email": normalized_email,
        }
        normalized_name = (name or "").strip()
        if normalized_name:
            payload["name"] = normalized_name
        url = f"{self._server_url()}/api/system/tokens/bladeai"
        token = self._system_token()
        with httpx.Client(timeout=20.0) as client:
            response = client.post(
                url,
                headers={
                    "Authorization": f"Bearer {token}",
                    "Content-Type": "application/json",
                },
                content=json.dumps(payload, ensure_ascii=False),
            )
            if response.status_code == 404:
                raise RuntimeError(self._response_error_message(response))
            response.raise_for_status()
            data = response.json()
        if not isinstance(data, dict):
            raise RuntimeError("unexpected platform token response")
        return data

    def ensure_user_token(
        self,
        *,
        user_id: str | None = None,
        email: str | None = None,
        name: str | None = None,
    ) -> tuple[MulticaUserTokenRecord, bool]:
        normalized_user_id = (user_id or "").strip()
        normalized_email = (email or "").strip().lower()

        if normalized_user_id:
            cached = self._get_cached_by_user_id(normalized_user_id)
            if cached and cached.token:
                return cached, False
        if normalized_email:
            cached = self._get_cached_by_email(normalized_email)
            if cached and cached.token:
                return cached, False

        record = self.repair_user_token(
            user_id=normalized_user_id or None,
            email=normalized_email or None,
            name=(name or "").strip() or None,
        )
        return record, True

    def ensure_user_token_with_validation(
        self,
        *,
        user_id: str | None = None,
        email: str | None = None,
        name: str | None = None,
        validate_interval_seconds: int = 1800,
    ) -> tuple[MulticaUserTokenRecord, bool]:
        record, created = self.ensure_user_token(user_id=user_id, email=email, name=name)
        if created:
            return record, True
        if not record.last_verified_at:
            refresh = True
        else:
            try:
                last = datetime.fromisoformat(record.last_verified_at)
                refresh = (datetime.now(timezone.utc) - last).total_seconds() > validate_interval_seconds
            except ValueError:
                refresh = True
        if not refresh:
            return record, False

        platform_user = self._find_system_user(email=record.email, user_id=record.user_id)
        if platform_user is None:
            repaired = self.repair_user_token(
                user_id=record.user_id,
                email=record.email,
                name=record.name,
            )
            return repaired, True
        token_hashes = self._extract_token_hashes(platform_user)
        if not token_hashes:
            raise RuntimeError("platform token hash unavailable")
        matched_hashes = self._local_token_hash_candidates(record) & token_hashes
        if matched_hashes:
            matched_hash = next(iter(matched_hashes))
            return self._save_mapping(
                user_id=self._system_user_id(platform_user) or record.user_id,
                email=self._system_user_email(platform_user) or record.email,
                name=str(platform_user.get("name") or "").strip() or record.name,
                token=record.token,
                pat_id=record.pat_id,
                token_prefix=record.token_prefix,
                token_hash=matched_hash,
                expires_at=record.expires_at,
                last_used_at=record.last_used_at,
                last_verified_at=datetime.now(timezone.utc).isoformat(),
            ), False

        raise RuntimeError("token mismatch")

    def repair_user_token(
        self,
        *,
        user_id: str | None = None,
        email: str | None = None,
        name: str | None = None,
    ) -> MulticaUserTokenRecord:
        normalized_user_id = (user_id or "").strip()
        normalized_email = (email or "").strip().lower()
        normalized_name = (name or "").strip() or normalized_email
        if not normalized_email and not normalized_user_id:
            raise RuntimeError("email or user_id is required")

        created_user = self._find_system_user(email=normalized_email, user_id=normalized_user_id)
        if created_user is None:
            created_user = self.create_system_user(
                email=normalized_email,
                name=normalized_name,
                user_id=normalized_user_id or None,
            )
        resolved_user_id = (
            str(created_user.get("id") or created_user.get("user_id") or "").strip()
            or normalized_user_id
        )
        resolved_email = (
            str(created_user.get("email") or "").strip().lower()
            or normalized_email
        )
        resolved_name = str(created_user.get("name") or "").strip() or normalized_name

        token_payload = self._create_or_reuse_bladeai_pat(
            email=resolved_email or None,
            name=resolved_name or None,
        )
        plain_token = str(token_payload.get("token") or "").strip()
        if not plain_token:
            raise RuntimeError("multica token response missing token")
        token_hash = self._extract_token_hash(token_payload) or self._sha256_hex(plain_token)

        if not resolved_user_id:
            matched = self._find_system_user(email=resolved_email)
            if matched is not None:
                resolved_user_id = self._system_user_id(matched)
        if not resolved_user_id:
            raise RuntimeError("cannot resolve platform user_id for mapping")

        return self._save_mapping(
            user_id=resolved_user_id,
            email=resolved_email,
            name=resolved_name,
            token=plain_token,
            pat_id=str(token_payload.get("id") or "").strip(),
            token_prefix=str(token_payload.get("token_prefix") or "").strip(),
            token_hash=token_hash,
            expires_at=(
                str(token_payload.get("expires_at"))
                if token_payload.get("expires_at") is not None
                else None
            ),
            last_used_at=(
                str(token_payload.get("last_used_at"))
                if token_payload.get("last_used_at") is not None
                else None
            ),
            last_verified_at=datetime.now(timezone.utc).isoformat(),
        )

    def check_cached_user_token(
        self,
        *,
        user_id: str | None = None,
        email: str | None = None,
    ) -> tuple[bool, str, str]:
        normalized_user_id = (user_id or "").strip()
        normalized_email = (email or "").strip().lower()
        record = None
        if normalized_user_id:
            record = self._get_cached_by_user_id(normalized_user_id)
        if record is None and normalized_email:
            record = self._get_cached_by_email(normalized_email)
        if record is None or not record.token:
            return False, "missing local token", ""
        token_prefix = record.token[:12]

        platform_user = self._find_system_user(email=record.email, user_id=record.user_id)
        if platform_user is None:
            return False, "user not found", token_prefix
        token_hashes = self._extract_token_hashes(platform_user)
        if not token_hashes:
            return False, "platform token hash unavailable", token_prefix

        matched_hashes = self._local_token_hash_candidates(record) & token_hashes
        if not matched_hashes:
            return False, "token mismatch", token_prefix
        matched_hash = next(iter(matched_hashes))

        self._save_mapping(
            user_id=self._system_user_id(platform_user) or record.user_id,
            email=self._system_user_email(platform_user) or record.email,
            name=str(platform_user.get("name") or "").strip() or record.name,
            token=record.token,
            pat_id=record.pat_id,
            token_prefix=record.token_prefix,
            token_hash=matched_hash,
            expires_at=record.expires_at,
            last_used_at=record.last_used_at,
            last_verified_at=datetime.now(timezone.utc).isoformat(),
        )
        return True, "ok", token_prefix


# Backward-compatible alias
MulticaService = AgentPlatformService
