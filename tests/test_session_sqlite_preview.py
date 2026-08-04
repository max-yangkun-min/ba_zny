"""SQLite 文件预览的只读读取逻辑。"""

from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest

from blade_agent.server.routes._session_sqlite import (
    MAX_CELL_CHARS,
    SqliteReadError,
    list_tables,
    read_table,
)


@pytest.fixture
def sample_db(tmp_path: Path) -> Path:
    db_path = tmp_path / "data.db"
    conn = sqlite3.connect(db_path)
    conn.execute("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, avatar BLOB)")
    conn.executemany(
        "INSERT INTO users (id, name, avatar) VALUES (?, ?, ?)",
        [(index, f"用户{index}", b"\x00\x01\x02") for index in range(1, 6)],
    )
    conn.execute('CREATE TABLE "怪 表""名" (v TEXT)')
    conn.execute('INSERT INTO "怪 表""名" (v) VALUES (?)', ("x" * (MAX_CELL_CHARS + 10),))
    conn.execute("CREATE VIEW active_users AS SELECT id, name FROM users WHERE id > 2")
    conn.commit()
    conn.close()
    return db_path


def test_list_tables_reports_tables_views_and_row_counts(sample_db: Path) -> None:
    tables = {item["name"]: item for item in list_tables(sample_db)}

    assert tables["users"]["type"] == "table"
    assert tables["users"]["row_count"] == 5
    assert tables['怪 表"名']["row_count"] == 1
    assert tables["active_users"]["type"] == "view"
    assert tables["active_users"]["row_count"] == 3
    assert not any(name.startswith("sqlite_") for name in tables)


def test_read_table_paginates_and_keeps_schema(sample_db: Path) -> None:
    page = read_table(sample_db, "users", offset=2, limit=2)

    assert page["columns"] == ["id", "name", "avatar"]
    assert page["total"] == 5
    assert [row[1] for row in page["rows"]] == ["用户3", "用户4"]
    assert "CREATE TABLE users" in page["create_sql"]


def test_read_table_summarizes_blobs_and_truncates_long_text(sample_db: Path) -> None:
    users = read_table(sample_db, "users", offset=0, limit=1)
    assert users["rows"][0][2] == "<二进制数据 3 字节>"

    weird = read_table(sample_db, '怪 表"名', offset=0, limit=1)
    cell = weird["rows"][0][0]
    assert cell.endswith("…")
    assert len(cell) == MAX_CELL_CHARS + 1


def test_read_table_rejects_unknown_table(sample_db: Path) -> None:
    # 表名不在 sqlite_master 里就直接拒绝，不会被拼进 SQL 执行。
    with pytest.raises(SqliteReadError, match="没有这张表"):
        read_table(sample_db, "users; DROP TABLE users", offset=0, limit=10)


def test_non_sqlite_file_reports_readable_error(tmp_path: Path) -> None:
    bogus = tmp_path / "notes.db"
    bogus.write_text("这其实是一个文本文件", encoding="utf-8")

    with pytest.raises(SqliteReadError):
        list_tables(bogus)


def test_limit_is_capped(sample_db: Path) -> None:
    page = read_table(sample_db, "users", offset=0, limit=10_000)
    assert page["limit"] == 200


def test_reads_database_under_non_ascii_path(tmp_path: Path) -> None:
    """真实会话工作区是 /root/智能助手工作空间/<会话>，路径带中文。"""
    workspace = tmp_path / "智能助手工作空间" / "会话 1" / "pb_data"
    workspace.mkdir(parents=True)
    db_path = workspace / "data.db"
    conn = sqlite3.connect(db_path)
    conn.execute("CREATE TABLE posts (id INTEGER, title TEXT)")
    conn.execute("INSERT INTO posts VALUES (1, '第一篇')")
    conn.commit()
    conn.close()

    assert [item["name"] for item in list_tables(db_path)] == ["posts"]
    assert read_table(db_path, "posts", offset=0, limit=10)["rows"] == [[1, "第一篇"]]


def test_read_only_connection_refuses_writes(sample_db: Path) -> None:
    import sqlite3 as _sqlite3

    from blade_agent.server.routes._session_sqlite import _connect

    with _connect(sample_db) as conn, pytest.raises(_sqlite3.OperationalError):
        conn.execute("DELETE FROM users")


def test_large_integers_are_returned_as_strings(tmp_path: Path) -> None:
    """SQLite 是 64 位整数，超出 JS 安全范围的值走 JSON 会被静默舍入。"""
    db_path = tmp_path / "big.db"
    conn = sqlite3.connect(db_path)
    conn.execute("CREATE TABLE nums (small INTEGER, big INTEGER, negative INTEGER)")
    conn.execute("INSERT INTO nums VALUES (?, ?, ?)", (42, 9007199254740993, -9007199254740993))
    conn.commit()
    conn.close()

    row = read_table(db_path, "nums", offset=0, limit=1)["rows"][0]
    assert row == [42, "9007199254740993", "-9007199254740993"]


def test_unbounded_view_query_is_interrupted(tmp_path: Path) -> None:
    """SQLite 里可以存在永远不返回的查询，读到它不能把线程永久占住。"""
    db_path = tmp_path / "views.db"
    conn = sqlite3.connect(db_path)
    conn.execute(
        "CREATE VIEW endless AS "
        "WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq) SELECT n FROM seq"
    )
    conn.commit()
    conn.close()

    import blade_agent.server.routes._session_sqlite as sqlite_preview

    # 把预算压到 0.5 秒，免得单测真的等满 5 秒。
    original = sqlite_preview.QUERY_TIME_BUDGET_SECONDS
    sqlite_preview.QUERY_TIME_BUDGET_SECONDS = 0.5
    try:
        with pytest.raises(SqliteReadError):
            read_table(db_path, "endless", offset=0, limit=10)
    finally:
        sqlite_preview.QUERY_TIME_BUDGET_SECONDS = original


def test_non_finite_reals_are_stringified(tmp_path: Path) -> None:
    """inf / nan 不是合法 JSON，原样返回会让响应 500。"""
    db_path = tmp_path / "reals.db"
    conn = sqlite3.connect(db_path)
    conn.execute("CREATE TABLE r (v REAL)")
    conn.execute("INSERT INTO r VALUES (9e999), (1.5)")
    conn.commit()
    conn.close()

    rows = read_table(db_path, "r", offset=0, limit=10)["rows"]
    assert rows == [["inf"], [1.5]]
