"""Rebuildable session conversation and workspace filename search projections."""

from __future__ import annotations

from collections.abc import Callable, Iterable
from dataclasses import dataclass
from datetime import datetime, timezone
import json
import os
import re
import logging
from pathlib import Path
from typing import Literal
import uuid

import sqlalchemy as sa

from .. import db
from ..db_models import (
    AgentBoardSession,
    ScheduledSessionRow,
    SessionRow,
    SessionSearchDocumentRow,
    SessionSearchFileIndexRow,
    SessionSearchFileRow,
)
from ..workspace.file_watcher import iter_visible_files
from ._index_serialization import row_to_info

from .history import (
    DETACHED_ANNOTATION_KINDS,
    FILE_REF_PREFIX,
    history_stat_signature,
)
from .index import SessionIndex, SessionInfo, _escape_like_prefix

logger = logging.getLogger(__name__)


def _user_home_unavailable(exc: BaseException) -> bool:
    """Whether the workspace probe failed because this host cannot resolve the home.

    With a Blade OS deployment the session workspace is derived from the owner's
    validated OAuth subject.  A session whose owner never bound OAuth, or no
    longer exists, raises from the resolver instead of yielding a path.  For
    search that is the same fact as a missing directory: this host cannot
    reconcile the session, so one such session must not abort the whole scan.

    Imported lazily: the engine runtime pulls in most of the host layer and
    search indexing must not depend on it at import time.
    """
    from .._engine_runtime import UserHomeUnavailableError

    return isinstance(exc, UserHomeUnavailableError)

MAX_MESSAGE_CHARS = 20_000
MAX_BODY_CHARS = 2_000_000
MAX_FILES_PER_SESSION = 5_000
MAX_QUERY_LENGTH = 200
FILE_INDEX_PENDING_PREFIX = "pending:"
VISIBLE_HISTORY_SIGNATURE_PREFIX = "visible-v2:"
HISTORY_DIRTY_PREFIX = "dirty:"
_SYSTEM_REMINDER = re.compile(r"<system-reminder>.*?(?:</system-reminder>|$)", re.I | re.S)


@dataclass(frozen=True, slots=True)
class SearchItem:
    type: Literal["conversation", "file"]
    session: SessionInfo
    snippet: str
    matched: Literal["title", "content", "name", "path"]
    path: str | None = None
    name: str | None = None


@dataclass(frozen=True, slots=True)
class SearchResult:
    items: list[SearchItem]
    truncated: bool


def normalize_search_query(query: str) -> str:
    value = query.strip()
    if not 1 <= len(value) <= MAX_QUERY_LENGTH:
        raise ValueError("搜索关键词长度必须在 1 到 200 个字符之间")
    return value


_CONTROL_RECORD_KINDS = frozenset(
    {
        "session_header",
        "run_start",
        "step_start",
        "step_end",
        "loop_started",
        "loop_ended",
        "run_end",
        "run_rejected",
        "truncate",
    }
)


def _extract_visible_message_value(
    raw: dict[str, object],
) -> tuple[bool, str] | None:
    """Return ``(is_file_ref, text_or_ref)`` for user/assistant messages only."""
    if raw.get("kind") != "message":
        return None
    message = raw.get("message")
    if not isinstance(message, dict) or message.get("role") not in (
        "user",
        "assistant",
    ):
        return None
    content = message.get("content")
    if isinstance(content, list):
        text = "".join(
            part["text"]
            for part in content
            if isinstance(part, dict)
            and part.get("type") == "text"
            and isinstance(part.get("text"), str)
        )
        return False, _SYSTEM_REMINDER.sub("", text).strip()[:MAX_MESSAGE_CHARS]
    if isinstance(content, str):
        if content.startswith(FILE_REF_PREFIX):
            return True, content
        return False, _SYSTEM_REMINDER.sub("", content).strip()[:MAX_MESSAGE_CHARS]
    return None


def _resolve_visible_file_ref(content: str, history_dir: Path) -> str | None:
    name = content.removeprefix(FILE_REF_PREFIX)
    if name in {"", ".", ".."} or "/" in name or "\\" in name:
        return None
    directory = history_dir / "tool-results"
    path = directory / name
    try:
        if directory.is_symlink() or path.is_symlink() or not path.is_file():
            return None
        return path.read_text(encoding="utf-8")
    except (OSError, UnicodeError):
        return None


def _stream_visible_conversation(history_path: Path) -> tuple[str, str]:
    """Stream-parse ``session.jsonl`` and extract active-branch visible text.

    Avoids loading giant tool outputs, run specs, and detached annotations into
    Python memory during startup or background search index rebuilds.
    """
    parents: dict[str, str | None] = {}
    visible_entries: dict[str, tuple[bool, str]] = {}
    active_branch: str | None = None
    try:
        with history_path.open("rb") as handle:
            stat = os.fstat(handle.fileno())
            source_signature = f"{stat.st_size}:{stat.st_mtime_ns}"
            remaining = stat.st_size
            line_number = 0
            while remaining > 0:
                raw_line = handle.readline(remaining)
                if not raw_line:
                    break
                remaining -= len(raw_line)
                line_number += 1
                try:
                    line = raw_line.decode("utf-8")
                except UnicodeDecodeError as exc:
                    if remaining == 0 and exc.reason == "unexpected end of data":
                        break
                    raise
                line = line.strip()
                if not line:
                    continue
                try:
                    raw = json.loads(line)
                except json.JSONDecodeError as exc:
                    logger.warning(
                        "skipping corrupted history entry in %s at line %s: %s",
                        history_path,
                        line_number,
                        exc,
                    )
                    continue
                if not isinstance(raw, dict):
                    continue
                kind = raw.get("kind")
                if kind in DETACHED_ANNOTATION_KINDS or kind in _CONTROL_RECORD_KINDS:
                    continue
                if kind == "rewind_marker":
                    target = raw.get("target_id")
                    active_branch = target if isinstance(target, str) else None
                    continue
                entry_id = raw.get("id")
                if not isinstance(entry_id, str):
                    continue
                parent_id = raw.get("parent_id")
                parents[entry_id] = parent_id if isinstance(parent_id, str) else None
                if kind in {"mark_deprecated", "restore_deprecated"}:
                    active_branch = entry_id
                    visible_entries.pop(entry_id, None)
                    continue
                if raw.get("activate_branch") is not False:
                    active_branch = entry_id
                extracted = _extract_visible_message_value(raw)
                if extracted is not None:
                    visible_entries[entry_id] = extracted
                else:
                    visible_entries.pop(entry_id, None)
    except FileNotFoundError:
        return "", "missing"

    chain_ids: list[str] = []
    visited: set[str] = set()
    current = active_branch
    while current and current not in visited:
        visited.add(current)
        if current not in parents:
            break
        chain_ids.append(current)
        current = parents[current]
    chain_ids.reverse()

    history_dir = history_path.parent
    parts: list[str] = []
    total = 0
    for entry_id in chain_ids:
        item = visible_entries.get(entry_id)
        if item is None:
            continue
        remaining_chars = MAX_BODY_CHARS - total
        if remaining_chars <= 0:
            break
        is_ref, value = item
        if is_ref:
            resolved = _resolve_visible_file_ref(value, history_dir)
            if resolved is None:
                continue
            text = _SYSTEM_REMINDER.sub("", resolved).strip()[
                : min(remaining_chars, MAX_MESSAGE_CHARS)
            ]
        else:
            text = value[: min(remaining_chars, MAX_MESSAGE_CHARS)]
        if text:
            parts.append(text)
            total += len(text) + 2
    return "\n\n".join(parts), source_signature


def _visible_message_body(entries: Iterable[dict[str, object]], history_dir: Path) -> str:
    parts: list[str] = []
    total = 0
    for entry in entries:
        if entry.get("kind") != "message":
            continue
        message = entry.get("message")
        if not isinstance(message, dict) or message.get("role") not in ("user", "assistant"):
            continue
        remaining = MAX_BODY_CHARS - total
        if remaining <= 0:
            break
        content = message.get("content")
        if isinstance(content, list):
            text = "".join(
                part["text"]
                for part in content
                if isinstance(part, dict)
                and part.get("type") == "text"
                and isinstance(part.get("text"), str)
            )
        elif isinstance(content, str):
            text = content
            if content.startswith(FILE_REF_PREFIX):
                name = content.removeprefix(FILE_REF_PREFIX)
                if name in {"", ".", ".."} or "/" in name or "\\" in name:
                    continue
                directory = history_dir / "tool-results"
                path = directory / name
                try:
                    if directory.is_symlink() or path.is_symlink() or not path.is_file():
                        continue
                    text = path.read_text(encoding="utf-8")
                except (OSError, UnicodeError):
                    continue
        else:
            continue
        text = _SYSTEM_REMINDER.sub("", text).strip()[:min(remaining, MAX_MESSAGE_CHARS)]
        if text:
            parts.append(text)
            total += len(text) + 2  # Reserve the separator before the next part.
    return "\n\n".join(parts)


def _session_search_columns() -> tuple[sa.ColumnElement[object], ...]:
    return SessionIndex._SELECT_COLUMNS  # type: ignore[return-value]


def _history_signature_matches(path: Path, indexed_signature: str) -> bool:
    try:
        current_signature = history_stat_signature(path)
    except (OSError, PermissionError):
        return True
    if current_signature == "missing":
        return indexed_signature == "missing"
    if not indexed_signature.startswith(VISIBLE_HISTORY_SIGNATURE_PREFIX):
        return False
    indexed_signature = indexed_signature.removeprefix(VISIBLE_HISTORY_SIGNATURE_PREFIX)
    if indexed_signature == current_signature:
        return True

    try:
        indexed_size = int(indexed_signature.split(":", 1)[0])
        current_size = path.stat().st_size
    except (OSError, PermissionError, ValueError):
        return False
    if current_size <= indexed_size:
        return False

    try:
        with path.open("rb") as history_file:
            history_file.seek(indexed_size)
            for line in history_file:
                if not line.strip():
                    continue
                entry = json.loads(line)
                if (
                    not isinstance(entry, dict)
                    or entry.get("kind") not in DETACHED_ANNOTATION_KINDS
                ):
                    return False
    except (OSError, PermissionError, UnicodeError, json.JSONDecodeError):
        return False
    return True


class SessionSearchIndex:
    """Own the search projection for one host workspace.

    ``session_allowed`` is supplied by the server to keep Agent Board and daemon
    policy out of the host layer. The projection remains safe to rebuild when a
    session disappears or an indexing task fails.
    """

    def __init__(
        self,
        workspace: Path,
        *,
        session_index: SessionIndex | None = None,
        session_manager: object | None = None,
        session_workspace: Callable[[str], Path] | None = None,
        session_allowed: Callable[[str], bool] | None = None,
    ) -> None:
        self.workspace = workspace.resolve()
        self.index = session_index or SessionIndex(self.workspace)
        self._session_manager = session_manager
        self.session_workspace = session_workspace or (
            lambda session_id: self.workspace / session_id / "workspace"
        )
        self.session_allowed = session_allowed or (lambda _session_id: True)
        self._sessionmaker = db.get_sessionmaker(self.workspace / ".sessions.db")

    def rebuild_session(self, session_id: str) -> None:
        self.rebuild_conversation(session_id)
        self.rebuild_files(session_id)

    def rebuild_conversation(self, session_id: str) -> bool:
        """Publish only against the exact projection observed before scanning."""
        if not self.session_allowed(session_id):
            return False
        document = SessionSearchDocumentRow
        owner = sa.select(SessionRow.user_id, SessionRow.created_at).where(
            SessionRow.id == session_id,
            SessionRow.user_id != "",
        )
        with self._sessionmaker() as db_session:
            snapshot = db_session.execute(
                owner.add_columns(document.history_signature, document.indexed_at)
                .outerjoin(document, document.session_id == SessionRow.id)
            ).one_or_none()
        if snapshot is None:
            return False
        user_id, created_at, previous_signature, previous_indexed_at = snapshot

        body, history_signature = _stream_visible_conversation(
            self._history_path(session_id)
        )
        if history_signature != "missing":
            history_signature = VISIBLE_HISTORY_SIGNATURE_PREFIX + history_signature
        now = datetime.now(timezone.utc).isoformat()
        owner = owner.where(
            SessionRow.user_id == user_id, SessionRow.created_at == created_at
        )
        with self._sessionmaker() as db_session:
            if db.is_postgresql(db_session):
                # Serialize with owner changes and cascade deletion. SQLite
                # serializes writes and checks the owner in the DML below.
                if db_session.execute(owner.with_for_update()).first() is None:
                    return False
            if previous_signature is None:
                statement = db.dialect_insert(db_session)(document).from_select(
                    ["session_id", "user_id", "body", "history_signature", "indexed_at"],
                    owner.with_only_columns(
                        SessionRow.id, SessionRow.user_id, sa.literal(body),
                        sa.literal(history_signature), sa.literal(now),
                    ),
                ).on_conflict_do_nothing(index_elements=["session_id"])
            else:
                statement = sa.update(document).where(
                    document.session_id == session_id,
                    document.history_signature == previous_signature,
                    document.indexed_at == previous_indexed_at,
                    owner.exists(),
                ).values(
                    user_id=user_id, body=body, history_signature=history_signature,
                    indexed_at=now,
                )
            committed = db.rowcount(db_session.execute(statement)) == 1
            db_session.commit()
        return committed

    def pending_conversation_ids(self) -> list[str]:
        """Read the durable backlog in a stable order without probing history."""
        document = SessionSearchDocumentRow
        statement = (
            sa.select(SessionRow.id)
            .outerjoin(document, sa.and_(
                document.session_id == SessionRow.id,
                document.user_id == SessionRow.user_id,
            ))
            .where(
                SessionRow.user_id != "",
                ~sa.exists().where(ScheduledSessionRow.session_id == SessionRow.id),
                ~sa.exists().where(AgentBoardSession.session_id == SessionRow.id),
                sa.or_(
                    document.session_id.is_(None),
                    document.history_signature == "",
                    document.history_signature.startswith(HISTORY_DIRTY_PREFIX),
                ),
            )
            .order_by(SessionRow.id)
        )
        with self._sessionmaker() as db_session:
            return list(db_session.scalars(statement))

    def index_history(
        self, session_id: str, *, history=None  # noqa: ANN001
    ) -> list[dict[str, object]]:
        store = history or self._history_store(session_id)
        return [
            dict(entry)
            for entry in store.entries(materialize_external=False)
        ]

    def _history_path(self, session_id: str) -> Path:
        if self._session_manager is not None:
            return self._session_manager.history_dir(session_id) / "session.jsonl"
        return self.workspace / session_id / ".blade" / "history" / "session.jsonl"

    def _history_store(self, session_id: str):
        if self._session_manager is not None:
            return self._session_manager.history_store(session_id)
        from .history import JsonlHistoryStore

        return JsonlHistoryStore(
            self.workspace / session_id,
            history_dir=self.workspace / session_id / ".blade" / "history",
        )

    def rebuild_files(
        self,
        session_id: str,
        *,
        pending_token: str | None = None,
    ) -> bool:
        """Rebuild one file projection and return whether it was committed.

        Runtime-triggered rebuilds carry a durable generation token.  If a
        newer request invalidated the marker while this scan was in progress,
        the conditional update below turns this older rebuild into a no-op so
        it cannot publish a falsely-complete marker.
        """
        session = self.index.get(session_id)
        if (
            session is None
            or not session.user_id
            or not self.session_allowed(session_id)
        ):
            self._delete_file_projection(session_id)
            return False
        root = self._accessible_workspace_root(session_id)
        if root is None:
            return False
        path_iter = iter_visible_files(root)
        paths = []
        has_more = False
        for path in path_iter:
            if len(paths) == MAX_FILES_PER_SESSION:
                has_more = True
                break
            paths.append(path)
        if has_more:
            logger.warning(
                "session %s has more than %d searchable files; truncating",
                session_id,
                MAX_FILES_PER_SESSION,
            )
        updated_at = datetime.now(timezone.utc).isoformat()
        with self._sessionmaker() as db_session:
            expected_marker = (
                f"{FILE_INDEX_PENDING_PREFIX}{pending_token}"
                if pending_token is not None
                else None
            )
            if expected_marker is not None:
                current_marker = db_session.get(
                    SessionSearchFileIndexRow,
                    session_id,
                )
                if (
                    current_marker is None
                    or str(current_marker.indexed_at) != expected_marker
                ):
                    return False
            db_session.execute(
                sa.delete(SessionSearchFileRow).where(
                    SessionSearchFileRow.session_id == session_id
                )
            )
            if paths:
                db_session.execute(
                    sa.insert(SessionSearchFileRow),
                    [
                        {
                            "session_id": session_id,
                            "path": path,
                            "user_id": session.user_id,
                            "name": Path(path).name,
                            "updated_at": updated_at,
                        }
                        for path in paths
                    ],
                )
            if expected_marker is None:
                db_session.execute(
                    sa.delete(SessionSearchFileIndexRow).where(
                        SessionSearchFileIndexRow.session_id == session_id
                    )
                )
                db_session.execute(
                    sa.insert(SessionSearchFileIndexRow).values(
                        session_id=session_id,
                        user_id=session.user_id,
                        indexed_at=updated_at,
                    )
                )
            else:
                updated = db_session.execute(
                    sa.update(SessionSearchFileIndexRow)
                    .where(
                        SessionSearchFileIndexRow.session_id == session_id,
                        SessionSearchFileIndexRow.indexed_at == expected_marker,
                    )
                    .values(user_id=session.user_id, indexed_at=updated_at)
                )
                if db.rowcount(updated) != 1:
                    db_session.rollback()
                    return False
            db_session.commit()
        return True

    def mark_files_stale(
        self,
        session_id: str,
        token: str | None = None,
    ) -> str | None:
        """Persist an invalidation before an asynchronous rebuild starts.

        The marker carries a generation token.  Go treats ``pending:...`` as
        indexing, while an older rebuild can only publish if its token still
        matches.  Existing file rows remain available as best-effort stale
        results until the replacement transaction commits.
        """
        session = self.index.get(session_id)
        if (
            session is None
            or not session.user_id
            or not self.session_allowed(session_id)
        ):
            self._delete_file_projection(session_id)
            return None
        token = token or uuid.uuid4().hex
        marker = f"{FILE_INDEX_PENDING_PREFIX}{token}"
        with self._sessionmaker() as db_session:
            statement = db.dialect_insert(db_session)(SessionSearchFileIndexRow).values(
                session_id=session_id,
                user_id=session.user_id,
                indexed_at=marker,
            )
            statement = statement.on_conflict_do_update(
                index_elements=["session_id"],
                set_={
                    "user_id": statement.excluded.user_id,
                    "indexed_at": statement.excluded.indexed_at,
                },
            )
            db_session.execute(statement)
            db_session.commit()
        return token

    def mark_files_stale_many(self, session_ids: Iterable[str]) -> dict[str, str]:
        """Atomically persist invalidation generations for several sessions.

        Startup reconciliation discovers a set of sessions in one scan.  The
        set must become visible to readers as one durable barrier: committing
        one ``pending:<generation>`` row at a time lets a concurrent search
        observe the remaining sessions' old, apparently-complete markers.  A
        single transaction gives SQLite and PostgreSQL the same all-or-nothing
        visibility while retaining one generation token per session for the
        worker's fencing checks.

        Invalid or disallowed sessions are skipped (and their old projection
        rows are removed) just like :meth:`mark_files_stale`.  The caller can
        enqueue only the returned IDs; a missing token is therefore never an
        unfenced file rebuild.
        """
        unique_ids = list(dict.fromkeys(session_ids))
        if not unique_ids:
            return {}

        valid: list[tuple[str, str, str]] = []
        invalid: list[str] = []
        for session_id in unique_ids:
            session = self.index.get(session_id)
            if (
                session is None
                or not session.user_id
                or not self.session_allowed(session_id)
            ):
                invalid.append(session_id)
                continue
            valid.append((session_id, str(session.user_id), uuid.uuid4().hex))

        # Keep each statement below common SQLite/PG bind-parameter limits;
        # all chunks still share one transaction and therefore one visibility
        # boundary to concurrent search readers.
        dml_chunk_size = 200
        with self._sessionmaker() as db_session:
            for offset in range(0, len(invalid), dml_chunk_size):
                invalid_chunk = invalid[offset : offset + dml_chunk_size]
                db_session.execute(
                    sa.delete(SessionSearchFileRow).where(
                        SessionSearchFileRow.session_id.in_(invalid_chunk)
                    )
                )
                db_session.execute(
                    sa.delete(SessionSearchFileIndexRow).where(
                        SessionSearchFileIndexRow.session_id.in_(invalid_chunk)
                    )
                )
            for offset in range(0, len(valid), dml_chunk_size):
                valid_chunk = valid[offset : offset + dml_chunk_size]
                values = [
                    {
                        "session_id": session_id,
                        "user_id": user_id,
                        "indexed_at": f"{FILE_INDEX_PENDING_PREFIX}{token}",
                    }
                    for session_id, user_id, token in valid_chunk
                ]
                statement = db.dialect_insert(db_session)(
                    SessionSearchFileIndexRow
                ).values(values)
                statement = statement.on_conflict_do_update(
                    index_elements=["session_id"],
                    set_={
                        "user_id": statement.excluded.user_id,
                        "indexed_at": statement.excluded.indexed_at,
                    },
                )
                db_session.execute(statement)
            db_session.commit()

        return {session_id: token for session_id, _user_id, token in valid}

    def clear_files_stale(self, session_id: str, pending_token: str) -> bool:
        """Finish a failed file invalidation without stealing a newer one.

        A failed or cancelled rebuild must not leave a durable ``pending``
        marker behind forever.  Keep the presence row (an absent row is also
        reported as ``indexing`` by the Go reader), and only replace the
        marker when this generation still owns it.  The existing file rows are
        deliberately retained as the last best-effort projection; a later
        startup reconciliation or file change can refresh them.
        """
        if not pending_token:
            return False
        marker = f"{FILE_INDEX_PENDING_PREFIX}{pending_token}"
        updated_at = datetime.now(timezone.utc).isoformat()
        with self._sessionmaker() as db_session:
            updated = db_session.execute(
                sa.update(SessionSearchFileIndexRow)
                .where(
                    SessionSearchFileIndexRow.session_id == session_id,
                    SessionSearchFileIndexRow.indexed_at == marker,
                )
                .values(indexed_at=updated_at)
            )
            changed = db.rowcount(updated) == 1
            db_session.commit()
        return changed

    def delete_session(self, session_id: str) -> None:
        with self._sessionmaker.begin() as db_session:
            db_session.execute(
                sa.delete(SessionSearchDocumentRow).where(
                    SessionSearchDocumentRow.session_id == session_id
                )
            )
            self._delete_file_rows(db_session, session_id)

    def _delete_file_projection(self, session_id: str) -> None:
        with self._sessionmaker.begin() as db_session:
            self._delete_file_rows(db_session, session_id)

    @staticmethod
    def _delete_file_rows(db_session: sa.orm.Session, session_id: str) -> None:
        db_session.execute(
            sa.delete(SessionSearchFileRow).where(SessionSearchFileRow.session_id == session_id)
        )
        db_session.execute(
            sa.delete(SessionSearchFileIndexRow).where(
                SessionSearchFileIndexRow.session_id == session_id
            )
        )

    def _accessible_workspace_root(self, session_id: str) -> Path | None:
        """Return the workspace root this host can reconcile, or None.

        None covers every reason this host cannot reconcile the session: the
        path cannot be stat'ed, it is not a directory, it is a symlink, or the
        owner's home cannot be resolved on this host.  The stat probes stay
        inside the guard because a mounted user directory can raise ``OSError``
        on its own (EACCES, I/O error).
        """
        try:
            root = self.session_workspace(session_id)
            if not root.is_dir() or root.is_symlink():
                return None
            return root
        except (OSError, PermissionError):
            return None
        except Exception as exc:
            if _user_home_unavailable(exc):
                return None
            raise

    def _has_accessible_workspace(self, session_id: str) -> bool:
        return self._accessible_workspace_root(session_id) is not None

    def session_ids_with_accessible_workspaces(self) -> list[str]:
        """Return local sessions whose workspace can be reconciled here."""
        statement = sa.select(SessionRow.id).where(SessionRow.user_id.is_not(None))
        with self._sessionmaker() as db_session:
            session_ids = [str(row[0]) for row in db_session.execute(statement).all()]
        return [
            session_id
            for session_id in session_ids
            if self.session_allowed(session_id)
            and self._has_accessible_workspace(session_id)
        ]

    def session_ids_with_file_projections(self) -> list[str]:
        """Return sessions that already have derived file-search state.

        A workspace can disappear while the service is stopped.  Such a
        session is not returned by :meth:`session_ids_with_accessible_workspaces`,
        but its retained file rows still need a durable pending marker on the
        next startup so readers do not treat stale results as complete.
        Include either the presence marker or derived rows: old databases may
        contain one without the other.
        """
        marker_exists = sa.exists(
            sa.select(1).where(
                SessionSearchFileIndexRow.session_id == SessionRow.id
            )
        )
        file_rows_exist = sa.exists(
            sa.select(1).where(
                SessionSearchFileRow.session_id == SessionRow.id
            )
        )
        statement = sa.select(SessionRow.id).where(
            SessionRow.user_id.is_not(None),
            sa.or_(marker_exists, file_rows_exist),
        )
        with self._sessionmaker() as db_session:
            session_ids = [str(row[0]) for row in db_session.execute(statement).all()]
        return [
            session_id
            for session_id in session_ids
            if self.session_allowed(session_id)
        ]

    def has_pending_file_index_for_user(self, user_id: str) -> bool:
        """Return whether a local session still owns a durable pending marker."""
        if not user_id:
            return False
        statement = (
            sa.select(SessionRow.id)
            .join(
                SessionSearchFileIndexRow,
                SessionSearchFileIndexRow.session_id == SessionRow.id,
            )
            .where(
                SessionRow.user_id == user_id,
                SessionSearchFileIndexRow.indexed_at.like(
                    f"{FILE_INDEX_PENDING_PREFIX}%"
                ),
            )
        )
        with self._sessionmaker() as db_session:
            session_ids = [str(row[0]) for row in db_session.execute(statement).all()]
        return any(self.session_allowed(session_id) for session_id in session_ids)

    def session_ids_without_files(self) -> list[str]:
        statement = (
            sa.select(SessionRow.id)
            .outerjoin(
                SessionSearchFileIndexRow,
                SessionSearchFileIndexRow.session_id == SessionRow.id,
            )
            .where(
                SessionRow.user_id.is_not(None),
                SessionSearchFileIndexRow.session_id.is_(None),
            )
        )
        with self._sessionmaker() as db_session:
            return [
                str(row[0])
                for row in db_session.execute(statement).all()
                if self.session_allowed(str(row[0]))
                and self._has_accessible_workspace(str(row[0]))
            ]

    def _stale_session_ids(
        self, *, user_id: str | None = None, reconcile: bool = False,
    ) -> list[str]:
        document = SessionSearchDocumentRow
        statement = sa.select(
            SessionRow.id, document.history_signature, document.indexed_at,
        ).outerjoin(document, sa.and_(
            document.session_id == SessionRow.id,
            document.user_id == SessionRow.user_id,
        ))
        conditions = [SessionRow.user_id != ""]
        if user_id is not None:
            conditions.append(SessionRow.user_id == user_id)
        statement = statement.where(*conditions).order_by(SessionRow.id)
        with self._sessionmaker() as db_session:
            rows = db_session.execute(statement).all()
        stale: list[str] = []
        for session_id, signature, indexed_at in rows:
            if not self.session_allowed(session_id):
                continue
            if not signature or signature.startswith(HISTORY_DIRTY_PREFIX):
                stale.append(session_id)
                continue
            if _history_signature_matches(self._history_path(session_id), signature):
                continue
            if reconcile:
                # Only fence the legacy snapshot we inspected. A live
                # consumer or publisher may have updated it during the probe.
                with self._sessionmaker.begin() as db_session:
                    changed = db_session.execute(sa.update(document).where(
                        document.session_id == session_id,
                        document.history_signature == signature,
                        document.indexed_at == indexed_at,
                    ).values(
                        history_signature=HISTORY_DIRTY_PREFIX + uuid.uuid4().hex,
                        body="", indexed_at="",
                    ))
                    if db.rowcount(changed) != 1:
                        continue
            stale.append(session_id)
        return stale

    def reconcile_conversation_ids(self) -> list[str]:
        return self._stale_session_ids(reconcile=True)

    def has_stale_session_for_user(self, user_id: str) -> bool:
        return bool(self._stale_session_ids(user_id=user_id))

    def stale_session_ids(self, limit: int | None = None) -> list[str]:
        session_ids = self._stale_session_ids()
        return session_ids if limit is None else session_ids[:limit]

    def search(self, *, user_id: str, q: str, limit: int = 50) -> SearchResult:
        query = normalize_search_query(q)
        limit = max(1, min(limit, 100))
        lowered = query.lower()
        pattern = f"%{_escape_like_prefix(lowered)}%"
        title = sa.func.lower(SessionRow.intent).like(pattern, escape="\\")
        body = sa.func.lower(SessionSearchDocumentRow.body).like(pattern, escape="\\")
        file_name = sa.func.lower(SessionSearchFileRow.name).like(pattern, escape="\\")
        file_path = sa.func.lower(SessionSearchFileRow.path).like(pattern, escape="\\")
        session_columns = _session_search_columns()
        items: list[SearchItem] = []
        with self._sessionmaker() as db_session:
            conversation_rows = db_session.execute(
                sa.select(*session_columns, SessionSearchDocumentRow.body)
                .outerjoin(
                    SessionSearchDocumentRow,
                    SessionSearchDocumentRow.session_id == SessionRow.id,
                )
                .where(
                    SessionRow.user_id == user_id,
                    ~sa.exists().where(ScheduledSessionRow.session_id == SessionRow.id),
                    sa.or_(
                        title,
                        sa.and_(
                            SessionSearchDocumentRow.user_id == user_id,
                            body,
                        ),
                    ),
                )
                .order_by(
                    sa.case((title, 0), else_=1),
                    SessionRow.updated_at.desc(),
                    SessionRow.id,
                )
            ).all()
            file_rows = db_session.execute(
                sa.select(
                    *session_columns,
                    SessionSearchFileRow.path,
                    SessionSearchFileRow.name,
                )
                .join(
                    SessionSearchFileRow,
                    SessionSearchFileRow.session_id == SessionRow.id,
                )
                .where(
                    SessionRow.user_id == user_id,
                    ~sa.exists().where(ScheduledSessionRow.session_id == SessionRow.id),
                    SessionSearchFileRow.user_id == user_id,
                    sa.or_(file_name, file_path),
                )
                .order_by(
                    sa.case((file_name, 0), else_=1),
                    SessionRow.updated_at.desc(),
                    SessionSearchFileRow.path,
                )
            ).all()
        for row in conversation_rows:
            info = row_to_info(
                row[: len(session_columns)], legacy_checker=self.index._legacy_checker
            )
            if not self.session_allowed(info.id):
                continue
            matched = "title" if lowered in info.intent.lower() else "content"
            body_text = str(row[len(session_columns)] or "")
            items.append(
                SearchItem(
                    "conversation",
                    info,
                    make_snippet(
                        info.intent if matched == "title" else body_text, lowered
                    ),
                    matched,
                )
            )
        for row in file_rows:
            info = row_to_info(
                row[: len(session_columns)], legacy_checker=self.index._legacy_checker
            )
            if not self.session_allowed(info.id):
                continue
            path, name = (
                str(row[len(session_columns)]),
                str(row[len(session_columns) + 1]),
            )
            matched = "name" if lowered in name.lower() else "path"
            items.append(SearchItem("file", info, path, matched, path=path, name=name))
        items.sort(
            key=lambda item: (
                0 if item.matched in {"title", "name"} else 1,
                -item.session.updated_at.timestamp(),
                item.path or item.session.id,
            )
        )
        return SearchResult(items[:limit], len(items) > limit)


SNIPPET_LEAD_CHARS = 10
SNIPPET_TRAIL_CHARS = 50
SNIPPET_MAX_CHARS = 100
_WHITESPACE_RE = re.compile(r"\s+")
_ELLIPSIS = "…"

def make_snippet(
    text: str,
    q_lower: str,
    *,
    lead: int = SNIPPET_LEAD_CHARS,
    trail: int = SNIPPET_TRAIL_CHARS,
) -> str:
    """对一段命中文本提取关键词附近的预览。

    把关键词放在靠前位置（保留 ``lead`` 字符上文，``trail`` 字符下文），
    便于侧栏窄容器单行/双行截断时仍能看到高亮。

    - 按字符（非字节）截窗
    - 把所有空白塌缩成单空格
    - 两端按需补省略号
    - 总长度不超过 SNIPPET_MAX_CHARS
    """
    if not text or not q_lower:
        return ""
    collapsed = _WHITESPACE_RE.sub(" ", text).strip()
    if not collapsed:
        return ""
    lower = collapsed.lower()
    idx = lower.find(q_lower)
    if idx < 0:
        return collapsed[:SNIPPET_MAX_CHARS]
    start = max(0, idx - lead)
    end = min(len(collapsed), idx + len(q_lower) + trail)
    snippet = collapsed[start:end]
    if start > 0:
        snippet = _ELLIPSIS + snippet
    if end < len(collapsed):
        snippet = snippet + _ELLIPSIS
    if len(snippet) > SNIPPET_MAX_CHARS:
        snippet = snippet[:SNIPPET_MAX_CHARS] + _ELLIPSIS
    return snippet
