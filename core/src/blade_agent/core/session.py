"""Session management: SQLite index + JSONL conversation persistence.

Workspace layout:
    workspace/
        .sessions.db            # SQLite index (WAL mode)
        {session_id}/
            plan.md
            .agent/
                session.jsonl   # append-only conversation log
                subagents/
                tool-results/
"""

from __future__ import annotations

import json
import os
import re
import sqlite3
import threading
from datetime import datetime
from pathlib import Path
import shutil
from typing import Any

from .entries import (
    EntryKind,
    LLM_CONTEXT_KINDS,
    MessageEntry,
    RewindMarkerEntry,
    SessionHeaderEntry,
    UI_VISIBLE_KINDS,
    _EntryBase,
    _now,
)
from .models import SessionInfo, SessionStatus

TOOL_RESULT_THRESHOLD = 10 * 1024  # 10KB
FILE_REF_PREFIX = "__FILE__:"
_SYSTEM_REMINDER_RE = re.compile(
    r"^\s*<system-reminder>\s*[\s\S]*?\s*</system-reminder>\s*$",
    re.IGNORECASE,
)


def _generate_id(existing: set[str]) -> str:
    while True:
        eid = os.urandom(4).hex()
        if eid not in existing:
            return eid


def _extract_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(
            part.get("text", "")
            for part in content
            if isinstance(part, dict) and part.get("type") == "text"
        )
    return str(content)


def _is_system_reminder(content: Any) -> bool:
    return bool(_SYSTEM_REMINDER_RE.match(_extract_text(content)))


# ---------------------------------------------------------------------------
# SQLite session index
# ---------------------------------------------------------------------------


class SessionIndex:
    """SQLite-backed session index at workspace/.sessions.db."""

    def __init__(self, workspace: Path) -> None:
        self._workspace = workspace
        self._db_path = workspace / ".sessions.db"
        self._lock = threading.Lock()
        workspace.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(
            str(self._db_path), timeout=10, check_same_thread=False
        )
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute("PRAGMA busy_timeout=5000")
        self._conn.execute(
            """
            CREATE TABLE IF NOT EXISTS sessions (
                id TEXT PRIMARY KEY,
                intent TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'created',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                plan_summary TEXT
            )
            """
        )
        # Migration: add user_id column if missing
        cols = {
            row[1]
            for row in self._conn.execute("PRAGMA table_info(sessions)").fetchall()
        }
        if "user_id" not in cols:
            self._conn.execute("ALTER TABLE sessions ADD COLUMN user_id TEXT")
        self._conn.commit()

    def create(
        self, session_id: str, intent: str, user_id: str | None = None
    ) -> SessionInfo:
        now = _now()
        now_str = now.isoformat()
        with self._lock:
            self._conn.execute(
                "INSERT INTO sessions (id, intent, status, created_at, updated_at, user_id) VALUES (?, ?, ?, ?, ?, ?)",
                (
                    session_id,
                    intent,
                    SessionStatus.CREATED.value,
                    now_str,
                    now_str,
                    user_id,
                ),
            )
            self._conn.commit()
        return SessionInfo(
            id=session_id,
            intent=intent,
            status=SessionStatus.CREATED,
            created_at=now,
            updated_at=now,
            user_id=user_id,
        )

    def update_status(
        self, session_id: str, status: SessionStatus, plan_summary: str | None = None
    ) -> None:
        now_str = _now().isoformat()
        with self._lock:
            if plan_summary is not None:
                self._conn.execute(
                    "UPDATE sessions SET status=?, updated_at=?, plan_summary=? WHERE id=?",
                    (status.value, now_str, plan_summary, session_id),
                )
            else:
                self._conn.execute(
                    "UPDATE sessions SET status=?, updated_at=? WHERE id=?",
                    (status.value, now_str, session_id),
                )
            self._conn.commit()

    def update_intent(self, session_id: str, intent: str) -> None:
        now_str = _now().isoformat()
        with self._lock:
            self._conn.execute(
                "UPDATE sessions SET intent=?, updated_at=? WHERE id=?",
                (intent, now_str, session_id),
            )
            self._conn.commit()

    def get(self, session_id: str) -> SessionInfo | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM sessions WHERE id=?", (session_id,)
            ).fetchone()
        if not row:
            return None
        return self._row_to_info(row)

    def list_all(self, user_id: str | None = None) -> list[SessionInfo]:
        with self._lock:
            if user_id is not None:
                rows = self._conn.execute(
                    "SELECT * FROM sessions WHERE user_id = ? ORDER BY created_at DESC",
                    (user_id,),
                ).fetchall()
            else:
                rows = self._conn.execute(
                    "SELECT * FROM sessions ORDER BY created_at DESC"
                ).fetchall()
        return [self._row_to_info(r) for r in rows]

    def list_resumable(self) -> list[SessionInfo]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM sessions WHERE status IN (?, ?) ORDER BY updated_at DESC",
                (SessionStatus.INTERRUPTED.value, SessionStatus.RUNNING.value),
            ).fetchall()
        return [self._row_to_info(r) for r in rows]

    @staticmethod
    def _row_to_info(row: tuple) -> SessionInfo:
        sid, intent, status, created, updated, summary = row[:6]
        uid = row[6] if len(row) > 6 else None
        return SessionInfo(
            id=sid,
            intent=intent,
            status=SessionStatus(status),
            created_at=datetime.fromisoformat(created.replace("Z", "+00:00")),
            updated_at=datetime.fromisoformat(updated.replace("Z", "+00:00")),
            plan_summary=summary,
            user_id=uid,
        )

    def close(self) -> None:
        self._conn.close()

    def delete(self, session_id: str) -> bool:
        """Delete a session row. Returns True when a row was removed."""
        with self._lock:
            cur = self._conn.execute("DELETE FROM sessions WHERE id=?", (session_id,))
            self._conn.commit()
        return cur.rowcount > 0


# ---------------------------------------------------------------------------
# JSONL conversation log (per-session)
# ---------------------------------------------------------------------------


class ConversationLog:
    """Append-only JSONL log for a single session's conversation.

    Two-layer architecture:
    - Layer 1: mixed list of typed entries (messages, markers, artifacts, etc.)
    - Layer 2: filtered views for LLM API (build_llm_context) and UI (build_ui_context)
    """

    def __init__(self, session_dir: Path) -> None:
        # 确保使用绝对路径，避免 cwd 变化导致路径解析错误
        self._session_dir = Path(session_dir).resolve()
        self._agent_dir = self._session_dir / ".agent"
        self._subagents_dir = self._agent_dir / "subagents"
        self._session_file = self._agent_dir / "session.jsonl"
        self.entries: list[dict[str, Any]] = []
        self.by_id: dict[str, dict[str, Any]] = {}
        self.leaf_id: str | None = None
        self._dir_ensured: bool = False

    @property
    def session_dir(self) -> Path:
        return self._session_dir

    @property
    def agent_dir(self) -> Path:
        return self._agent_dir

    # ---- create ----

    def create(self, session_id: str, model: str, intent: str) -> None:
        """Write session header."""
        self._agent_dir.mkdir(parents=True, exist_ok=True)
        header = SessionHeaderEntry(
            id=session_id,
            timestamp=_now(),
            model=model,
            intent=intent,
        )
        self._persist_entry(header)

    def create_subagent(self, agent_id: str, skill_name: str) -> ConversationLog:
        """Create a child JSONL under .agent/subagents/."""
        self._subagents_dir.mkdir(parents=True, exist_ok=True)

        child = ConversationLog.__new__(ConversationLog)
        child._session_dir = self._session_dir
        child._agent_dir = self._agent_dir
        child._subagents_dir = None
        child._session_file = self._subagents_dir / f"agent-{agent_id}.jsonl"
        child.entries = []
        child.by_id = {}
        child.leaf_id = None
        child._dir_ensured = True

        header = SessionHeaderEntry(
            timestamp=_now(),
            parent_session=str(self._session_file),
            agent_id=agent_id,
            skill_name=skill_name,
        )
        child._persist_entry(header)
        return child

    # ---- load ----

    def load(self) -> bool:
        if not self._session_file.exists():
            return False
        self.entries = []
        self.by_id = {}
        self.leaf_id = None
        _SENTINEL = object()
        rewind_target: object | str | None = _SENTINEL
        for line in self._session_file.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            entry = json.loads(line)
            self.entries.append(entry)
            kind = entry.get("kind")
            if kind == EntryKind.REWIND_MARKER:
                rewind_target = entry.get("target_id")
                continue
            if kind == EntryKind.SESSION_HEADER:
                continue
            eid = entry.get("id")
            if eid:
                self.by_id[eid] = entry
                if rewind_target is _SENTINEL:
                    self.leaf_id = eid
                else:
                    self.leaf_id = eid
                    rewind_target = _SENTINEL
        if rewind_target is not _SENTINEL:
            self.leaf_id = str(rewind_target) if rewind_target is not None else None
        return True

    def load_subagent(self, agent_id: str) -> ConversationLog | None:
        subagent_file = self._subagents_dir / f"agent-{agent_id}.jsonl"
        if not subagent_file.exists():
            return None
        child = ConversationLog.__new__(ConversationLog)
        child._session_dir = self._session_dir
        child._agent_dir = self._agent_dir
        child._subagents_dir = None
        child._session_file = subagent_file
        child.entries = []
        child.by_id = {}
        child.leaf_id = None
        child._dir_ensured = True
        child.load()
        return child

    # ---- resume ----

    def list_user_checkpoints(self) -> dict[str, Any]:
        """Return user message checkpoints as a tree plus active leaf."""
        from .executor.compaction import COMPACTION_SUMMARY_PREFIX

        user_ids: set[str] = set()
        user_entries: list[dict[str, Any]] = []

        for entry in self.entries:
            if entry.get("kind") != EntryKind.MESSAGE:
                continue
            msg = entry.get("message", {})
            if msg.get("role") != "user":
                continue
            content = msg.get("content", "")
            if isinstance(content, str) and COMPACTION_SUMMARY_PREFIX in content:
                continue
            if _is_system_reminder(content):
                continue
            user_ids.add(entry["id"])
            user_entries.append(entry)

        ancestor_cache: dict[str, str | None] = {}

        def find_user_ancestor(entry_id: str | None) -> str | None:
            if entry_id is None:
                return None
            cached = ancestor_cache.get(entry_id)
            if entry_id in ancestor_cache:
                return cached

            path: list[str] = []
            current = entry_id
            result: str | None = None

            while current:
                if current in ancestor_cache:
                    result = ancestor_cache[current]
                    break
                if current in user_ids:
                    result = current
                    break
                path.append(current)
                current = self.by_id.get(current, {}).get("parent_id")

            for node_id in path:
                ancestor_cache[node_id] = result
            ancestor_cache[entry_id] = result
            return result

        nodes: list[dict[str, Any]] = []
        for entry in user_entries:
            text = _extract_text(entry.get("message", {}).get("content", ""))
            nodes.append(
                {
                    "id": entry["id"],
                    "parent_id": find_user_ancestor(entry.get("parent_id")),
                    "timestamp": entry.get("timestamp", ""),
                    "content_preview": text[:80],
                    "content": text,
                }
            )

        return {"nodes": nodes, "leaf_id": find_user_ancestor(self.leaf_id)}

    def checkout(self, entry_id: str, position: str = "before") -> dict[str, Any]:
        """Checkout conversation to a specific position relative to a user message."""
        entry = self.by_id.get(entry_id)
        if not entry:
            raise ValueError(f"Entry '{entry_id}' not found")
        msg = entry.get("message", {})
        if msg.get("role") != "user":
            raise ValueError(f"Entry '{entry_id}' is not a user message")

        if position == "before":
            parent_id = entry.get("parent_id")
            self.leaf_id = parent_id
            marker = RewindMarkerEntry(timestamp=_now(), target_id=parent_id)
            self._persist_entry(marker)
            return {
                "id": entry_id,
                "content": _extract_text(msg.get("content", "")),
                "position": "before",
            }

        if position == "turn_end":
            children_map: dict[str, list[str]] = {}
            for current_entry in self.entries:
                eid = current_entry.get("id")
                pid = current_entry.get("parent_id")
                if eid and pid:
                    children_map.setdefault(pid, []).append(eid)

            current = entry_id
            while current in children_map:
                current = children_map[current][-1]

            self.leaf_id = current
            marker = RewindMarkerEntry(timestamp=_now(), target_id=current)
            self._persist_entry(marker)
            return {"id": entry_id, "content": "", "position": "turn_end"}

        raise ValueError(f"Invalid position: {position}")

    def rewind_to(self, entry_id: str) -> dict:
        """Rewind conversation to just before the given user message entry."""
        result = self.checkout(entry_id, "before")
        return {"id": result["id"], "content": result["content"]}

    def switch_to_branch(self, entry_id: str) -> dict:
        """Switch to the branch ending at the given user message."""
        result = self.checkout(entry_id, "turn_end")
        return {"id": result["id"], "leaf_id": self.leaf_id}

    # ---- write ----

    def append_message(
        self, message: dict[str, Any], *, loop_name: str = "root"
    ) -> str:
        """Append an LLM message (user/assistant/tool) as a MessageEntry."""
        eid = _generate_id(set(self.by_id.keys()))
        entry = MessageEntry(
            id=eid,
            parent_id=self.leaf_id,
            timestamp=_now(),
            loop_name=loop_name,
            message=self._maybe_externalize(eid, message),
        )
        raw = self._persist_entry(entry)
        self.by_id[eid] = raw
        self.leaf_id = eid
        return eid

    def append_entry(self, entry: _EntryBase) -> str:
        """Append a typed entry (planning marker, artifact, etc.) to the log."""
        eid = _generate_id(set(self.by_id.keys()))
        # Set id and parent_id on entry (overwrite defaults)
        entry.id = eid
        entry.parent_id = self.leaf_id
        entry.timestamp = _now()
        raw = self._persist_entry(entry)
        self.by_id[eid] = raw
        self.leaf_id = eid
        return eid

    # ---- read ----

    def _walk_chain(self, *, include_sub_loops: bool = False) -> list[dict[str, Any]]:
        """Walk the linked list from leaf to root, return entries in forward order."""
        if not self.entries:
            return []
        chain: list[dict[str, Any]] = []
        visited: set[str] = set()
        current = self.leaf_id
        while current and current not in visited:
            visited.add(current)
            entry = self.by_id.get(current)
            if not entry:
                break
            if not include_sub_loops and entry.get("loop_name", "root") != "root":
                current = entry.get("parent_id")
                continue
            chain.append(entry)
            current = entry.get("parent_id")
        chain.reverse()
        return chain

    def build_llm_context(
        self, *, include_sub_loops: bool = False
    ) -> list[dict[str, Any]]:
        """Build message list for LLM API calls.

        Filters out non-message entries and skips messages inside compressed
        planning phases (phases that have a corresponding PlanningSummaryEntry).
        """
        chain = self._walk_chain(include_sub_loops=include_sub_loops)
        if not chain:
            return []

        # First pass: find compressed planning phases
        # A planning phase is compressed if a PLANNING_SUMMARY exists after PLANNING_EXIT
        compressed_enter_ids: set[str] = set()
        i = 0
        while i < len(chain):
            entry = chain[i]
            if entry.get("kind") == EntryKind.PLANNING_ENTER:
                enter_id = entry["id"]
                # Look forward for EXIT then SUMMARY
                j = i + 1
                found_exit = False
                while j < len(chain):
                    jkind = chain[j].get("kind")
                    if jkind == EntryKind.PLANNING_EXIT:
                        found_exit = True
                    elif jkind == EntryKind.PLANNING_SUMMARY and found_exit:
                        compressed_enter_ids.add(enter_id)
                        break
                    j += 1
            i += 1

        # Second pass: filter
        result: list[dict[str, Any]] = []
        in_compressed = False
        for entry in chain:
            kind = entry.get("kind")
            if kind == EntryKind.PLANNING_ENTER:
                if entry["id"] in compressed_enter_ids:
                    in_compressed = True
                continue
            if kind == EntryKind.PLANNING_EXIT:
                in_compressed = False
                continue
            if in_compressed and kind == EntryKind.MESSAGE:
                continue  # skip original messages in compressed phase
            if kind in LLM_CONTEXT_KINDS:
                msg = entry.get("message", {})
                result.append(self._maybe_internalize(msg))

        return result

    # Keep old name as alias for callers not yet updated
    def build_context(self, *, include_sub_loops: bool = False) -> list[dict[str, Any]]:
        return self.build_llm_context(include_sub_loops=include_sub_loops)

    def infer_mode(self) -> str:
        """Infer planning/executing mode from conversation log entries.

        Walks the current chain and checks if there's an unmatched PLANNING_ENTER
        (i.e., one without a subsequent PLANNING_EXIT).
        """
        chain = self._walk_chain()
        in_planning = False
        for entry in chain:
            kind = entry.get("kind")
            if kind == EntryKind.PLANNING_ENTER:
                in_planning = True
            elif kind == EntryKind.PLANNING_EXIT:
                in_planning = False
        return "planning" if in_planning else "executing"

    def build_ui_context(self, *, include_sub_loops: bool = True) -> list[dict]:
        """Build entry list for UI rendering (includes markers, artifacts, etc.)."""
        chain = self._walk_chain(include_sub_loops=include_sub_loops)

        entries_out: list[dict] = []
        for entry in chain:
            kind = entry.get("kind")
            if kind not in UI_VISIBLE_KINDS:
                continue
            base = {
                "kind": kind,
                "entry_id": entry["id"],
                "parent_id": entry.get("parent_id"),
                "timestamp": entry.get("timestamp"),
                "loop_name": entry.get("loop_name", "root"),
            }
            if kind in (
                EntryKind.MESSAGE,
                EntryKind.PLANNING_SUMMARY,
                EntryKind.COMPACTION,
            ):
                message = self._maybe_internalize(entry["message"])
                base.update(message)
            elif kind in (
                EntryKind.PLANNING_ENTER,
                EntryKind.PLANNING_EXIT,
                EntryKind.ARTIFACT,
                EntryKind.ASK_USER_ANSWER,
            ):
                base["data"] = entry.get("data", {})
            entries_out.append(base)
        if include_sub_loops:
            for agent_id in self.list_subagents():
                sub_log = self.load_subagent(agent_id)
                if not sub_log:
                    continue
                # include_sub_loops=True so child's non-root loop_name entries are kept
                entries_out.extend(sub_log.build_ui_context(include_sub_loops=True))
        entries_out.sort(key=lambda entry: entry.get("timestamp") or "")
        return entries_out

    def resolve_message_content(self, message: dict[str, Any]) -> dict[str, Any]:
        """Return a message with any file-backed content inlined."""
        return self._maybe_internalize(message)

    def get_pending_tool_calls(self) -> list[tuple[str, dict]]:
        """Find tool_calls in the last assistant message that have no tool result."""
        last_assistant = None
        for entry in reversed(self.entries):
            if entry.get("kind") != EntryKind.MESSAGE:
                continue
            if entry.get("loop_name", "root") != "root":
                continue
            msg = entry["message"]
            if msg.get("role") == "assistant" and msg.get("tool_calls"):
                last_assistant = msg
                break
        if not last_assistant:
            return []
        answered: set[str] = set()
        for entry in self.entries:
            if entry.get("kind") != EntryKind.MESSAGE:
                continue
            msg = entry["message"]
            if msg.get("role") == "tool" and msg.get("tool_call_id"):
                answered.add(msg["tool_call_id"])
        return [
            (tc["id"], tc)
            for tc in last_assistant["tool_calls"]
            if tc["id"] not in answered
        ]

    def list_subagents(self) -> list[str]:
        if self._subagents_dir is None or not self._subagents_dir.exists():
            return []
        return [
            f.stem.removeprefix("agent-")
            for f in sorted(self._subagents_dir.glob("agent-*.jsonl"))
        ]

    # ---- internal ----

    def _persist_entry(
        self, entry: SessionHeaderEntry | RewindMarkerEntry | _EntryBase
    ) -> dict[str, Any]:
        """Serialize a Pydantic entry to JSONL and append to in-memory list."""
        raw = json.loads(entry.model_dump_json())
        if not self._dir_ensured:
            self._session_file.parent.mkdir(parents=True, exist_ok=True)
            self._dir_ensured = True
        with open(self._session_file, "a", encoding="utf-8") as f:
            f.write(json.dumps(raw, ensure_ascii=False) + "\n")
        self.entries.append(raw)
        return raw

    def _maybe_externalize(self, entry_id: str, message: dict) -> dict:
        content = message.get("content", "")
        if (
            not isinstance(content, str)
            or len(content.encode("utf-8")) <= TOOL_RESULT_THRESHOLD
        ):
            return message
        tr_dir = self._agent_dir / "tool-results"
        tr_dir.mkdir(parents=True, exist_ok=True)
        out_path = tr_dir / f"{entry_id}.txt"
        out_path.write_text(content, encoding="utf-8")
        msg_copy = dict(message)
        msg_copy["content"] = f"{FILE_REF_PREFIX}{entry_id}.txt"
        return msg_copy

    def _maybe_internalize(self, message: dict) -> dict:
        content = message.get("content", "")
        if not isinstance(content, str) or not content.startswith(FILE_REF_PREFIX):
            return message
        filename = content[len(FILE_REF_PREFIX) :]
        tr_path = self._agent_dir / "tool-results" / filename
        if tr_path.exists():
            msg_copy = dict(message)
            msg_copy["content"] = tr_path.read_text(encoding="utf-8")
            return msg_copy
        return message

    def delete_files(self) -> None:
        """Remove the entire session directory."""
        if self._session_dir.exists():
            shutil.rmtree(self._session_dir)
