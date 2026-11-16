"""Explicit local history writes for tests that do not run the Go service."""
from __future__ import annotations

from typing import Any
from pathlib import Path
from datetime import datetime
from blade_agent.host.sessions import JsonlHistoryStore, SessionManager


def without_timestamps(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Compare message bodies in tests whose subject is not input timing."""
    def body(content: Any) -> Any:
        if isinstance(content, list):
            if content and content[0].get("type") == "text" and body(content[0].get("text")) == "":
                return content[1:]
            return content
        if not isinstance(content, str):
            return content
        first, _, rest = content.partition("\n")
        if not first.startswith("[") or not first.endswith("]"):
            return content
        try:
            timestamp = datetime.fromisoformat(first[1:-1])
        except ValueError:
            return content
        return rest if timestamp.tzinfo is not None else content

    return [{**message, "content": body(message.get("content"))} for message in messages]

def bind_offline_history(manager: SessionManager, *, maintenance_owner: Any | None = None) -> None:
    """Explicit in-process writer for local replay fixtures, never production."""
    def write(session_id: str, operation: str, payload: dict[str, Any]) -> dict[str, Any]:
        if operation in {"delete", "purge"}:
            assert maintenance_owner is not None, "maintenance needs an explicit fixture owner"
            assert maintenance_owner.session_manager is manager
            if operation == "delete" and manager.index.get(session_id) is None:
                return {"deleted": False}
            if operation == "purge":
                assert manager.index.get(session_id) is None, "purge requires a deleted session"
            from blade_agent.host.sessions.image_migration import try_history_guard
            history = manager.history_dir(session_id) / "session.jsonl"
            with try_history_guard(history) as acquired:
                assert acquired, "offline fixture history is busy"
                runtime_state = manager.runtime_state_dir(session_id)
                if operation == "purge":
                    assert payload["runtime_state"] == str(runtime_state)
                    deleted = True
                else:
                    deleted = manager.index.delete(session_id, **payload)
                if deleted:
                    maintenance_owner._purge_deleted_session_files(session_id, runtime_state)
                    clear_offline_history_owned(manager, session_id, history_path=history)
                return {"deleted": deleted}
        assert operation == "write", operation
        assert payload["kind"] == "AppendRecord", payload["kind"]
        record = dict(payload["write"]["record"])
        store = JsonlHistoryStore(
            manager.session_root(session_id), history_dir=manager.history_dir(session_id),
            local_writes=True,
        )
        store._persist_raw(record)
        return {"record": record}

    manager.set_history_writer(write)


def clear_offline_history_owned(manager: SessionManager, session_id: str, *, history_path: Path | None = None) -> None:
    """Called only while the explicit test maintenance owner holds the guard."""
    history = history_path or manager.history_dir(session_id) / "session.jsonl"
    for child in history.parent.iterdir():
        if child.name != f".{history.name}.lock":
            manager._remove_path_best_effort(child, label="fixture history")
    manager.invalidate_history_cache(session_id)
