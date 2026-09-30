"""Host contracts for the single history writer and platform-tool effects."""

from __future__ import annotations

from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any
from pathlib import Path

# Server injects transport; host never imports the server or its HTTP client.
HistoryWrite = Callable[[str, str, dict[str, Any]], dict[str, Any]]


class HistoryWriteRejected(RuntimeError):
    """A write was queued but rejected by the owning runner at its boundary."""


_history_path: ContextVar[Path | None] = ContextVar("pending_history_path", default=None)


_pending_records: ContextVar[list[dict[str, Any]] | None] = ContextVar(
    "pending_history_records", default=None,
)


@contextmanager
def capture_pending_history_records(
    *, history_path: Path | None = None,
) -> Iterator[list[dict[str, Any]]]:
    """Return effects to the runner that already owns this session's lock."""
    records: list[dict[str, Any]] = []
    token = _pending_records.set(records)
    path_token = _history_path.set(history_path)
    try:
        yield records
    finally:
        _history_path.reset(path_token)
        _pending_records.reset(token)


def request_history_record(record: dict[str, Any]) -> None:
    records = _pending_records.get()
    if records is None:
        raise RuntimeError("History effects require the owning runner's tool request")
    records.append(record)


def pending_history_path() -> Path:
    path = _history_path.get()
    if path is None or _pending_records.get() is None:
        raise RuntimeError("History effects require the owning runner's tool request")
    return path
