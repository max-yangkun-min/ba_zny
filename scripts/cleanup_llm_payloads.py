#!/usr/bin/env python3
"""Clean captured LLM payload logs from workspace SQLite databases."""

from __future__ import annotations

import argparse
import shutil
import sqlite3
from pathlib import Path


PAYLOAD_TABLES = ("payload_annotations", "llm_payloads")


def _connect(db_path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(str(db_path), timeout=10)
    conn.execute("PRAGMA busy_timeout=5000")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def _table_exists(conn: sqlite3.Connection, table_name: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
        (table_name,),
    ).fetchone()
    return row is not None


def _count_rows(conn: sqlite3.Connection, table_name: str) -> int:
    if not _table_exists(conn, table_name):
        return 0
    row = conn.execute(f"SELECT COUNT(*) FROM {table_name}").fetchone()
    return int(row[0]) if row is not None else 0


def _clean_db(db_path: Path, *, yes: bool, vacuum: bool) -> bool:
    if not db_path.exists():
        print(f"skip missing: {db_path}")
        return False

    with _connect(db_path) as conn:
        counts = {table: _count_rows(conn, table) for table in PAYLOAD_TABLES}
        total = sum(counts.values())
        if total == 0:
            print(f"nothing to clean: {db_path}")
            return False

        print(
            f"{db_path}: "
            f"llm_payloads={counts['llm_payloads']}, "
            f"payload_annotations={counts['payload_annotations']}"
        )

        if not yes:
            return False

        for table in PAYLOAD_TABLES:
            if _table_exists(conn, table):
                conn.execute(f"DELETE FROM {table}")
        conn.commit()

    removed = _clean_bodies(db_path.parent)
    if removed:
        print(f"removed payload bodies: {removed}")

    if vacuum:
        with _connect(db_path) as conn:
            conn.execute("VACUUM")
        print(f"vacuumed: {db_path}")
    else:
        print(f"cleaned: {db_path}")
    return True


def _clean_bodies(workspace: Path) -> Path | None:
    """请求正文自 260910 起存在 workspace/.payloads 下，删表删不到它们。"""
    bodies = workspace / ".payloads"
    if not bodies.is_dir():
        return None
    shutil.rmtree(bodies, ignore_errors=True)
    return bodies


def main() -> int:
    parser = argparse.ArgumentParser(
        description=(
            "Remove LLM request payload logs from .payload_logs.db and legacy "
            ".sessions.db. Stop the server before using --yes."
        )
    )
    parser.add_argument(
        "--workspace",
        type=Path,
        default=Path("workspace"),
        help="Workspace directory that contains .sessions.db. Defaults to ./workspace.",
    )
    parser.add_argument(
        "--db",
        type=Path,
        action="append",
        default=None,
        help="Specific database file to clean. Can be passed multiple times.",
    )
    parser.add_argument(
        "--yes",
        action="store_true",
        help="Actually delete rows. Without this flag the script only prints counts.",
    )
    parser.add_argument(
        "--vacuum",
        action="store_true",
        help="Run VACUUM after deleting rows to shrink the database file.",
    )
    args = parser.parse_args()

    db_paths = args.db or [
        args.workspace / ".payload_logs.db",
        args.workspace / ".sessions.db",
    ]
    db_paths = [path.resolve() for path in db_paths]

    if not args.yes:
        print("dry run: pass --yes to delete rows")
    elif args.vacuum:
        print("cleaning and vacuuming; make sure the server is stopped")
    else:
        print("cleaning rows; pass --vacuum to shrink files")

    changed = False
    for db_path in db_paths:
        changed = _clean_db(db_path, yes=args.yes, vacuum=args.vacuum) or changed

    if not args.yes:
        print("no changes made")
    elif not changed:
        print("no payload rows were deleted")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
