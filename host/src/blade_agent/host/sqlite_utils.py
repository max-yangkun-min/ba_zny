"""Small SQLite helpers shared by host and server stores."""

from __future__ import annotations

from collections.abc import Iterable
from pathlib import Path
import sqlite3
from typing import Any


def connect_sqlite(
    db_path: str | Path,
    *,
    timeout: float = 10,
    check_same_thread: bool = False,
    row_factory: Any | None = None,
    pragmas: Iterable[str] = (),
) -> sqlite3.Connection:
    """Open a SQLite connection and close it if initialization fails."""

    conn = sqlite3.connect(
        str(db_path),
        timeout=timeout,
        check_same_thread=check_same_thread,
    )
    try:
        if row_factory is not None:
            conn.row_factory = row_factory
        for pragma in pragmas:
            conn.execute(pragma)
    except Exception:
        conn.close()
        raise
    return conn
