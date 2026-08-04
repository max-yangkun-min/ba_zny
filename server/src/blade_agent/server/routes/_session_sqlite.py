"""只读读取会话工作区里的 SQLite 文件，供文件预览展示。

快速搭建默认用 PocketBase，业务数据全都落在 `pb_data/data.db` 里。用户做完一个应用
想确认数据真的写进去了，之前只能让智能体跑命令行——这个模块把「有哪些表、表里有什么」
读出来，让文件预览直接看得到。

只读：连接用 `mode=ro` 打开，只跑 SELECT 和 PRAGMA，不写不改。
"""

from __future__ import annotations

import math
import sqlite3
import time
from pathlib import Path
from typing import Any

# 单次返回的行数上限。预览是"扫一眼数据对不对"，不是导出。
MAX_ROWS = 200
# 单个单元格的展示长度上限，避免一个大 JSON 字段把整个响应撑爆。
MAX_CELL_CHARS = 500
# JS 的 Number.MAX_SAFE_INTEGER。
MAX_SAFE_INTEGER = 2**53 - 1
# 单次预览的查询时间预算。不是防谁，是给自己兜底：SQLite 里可以存在永远不返回的
# 查询（无界递归 CTE 视图就是），没有这道闸，一次预览就会把处理它的线程永久占住。
# 实测 30 万行全表扫描的视图 COUNT 只要 0.01 秒，正常预览碰不到这个上限。
QUERY_TIME_BUDGET_SECONDS = 5.0
# 每执行这么多条 VM 指令回头看一眼时间。取小值，检查本身几乎不花钱。
_PROGRESS_CHECK_INTERVAL = 10_000


class SqliteReadError(Exception):
    """文件不是 SQLite、或者读取失败。"""


def _quote_identifier(name: str) -> str:
    """把表名安全地拼进 SQL。表名来自 sqlite_master，仍然按标识符转义。"""
    return '"' + name.replace('"', '""') + '"'


def _connect(path: Path) -> sqlite3.Connection:
    uri = f"file:{path.as_uri()[len('file://'):]}?mode=ro"
    try:
        conn = sqlite3.connect(uri, uri=True, timeout=2.0)
    except sqlite3.Error as exc:
        raise SqliteReadError(f"打不开这个数据库文件：{exc}") from exc
    deadline = time.monotonic() + QUERY_TIME_BUDGET_SECONDS
    # 回调返回非零 SQLite 就中断当前语句，抛 OperationalError（interrupted）。
    conn.set_progress_handler(
        lambda: 1 if time.monotonic() > deadline else 0, _PROGRESS_CHECK_INTERVAL
    )
    return conn


def _cell(value: Any) -> Any:
    if isinstance(value, bytes):
        return f"<二进制数据 {len(value)} 字节>"
    if isinstance(value, str) and len(value) > MAX_CELL_CHARS:
        return value[:MAX_CELL_CHARS] + "…"
    if isinstance(value, int) and not isinstance(value, bool) and abs(value) > MAX_SAFE_INTEGER:
        # SQLite 的 INTEGER 是 64 位，超过这个范围 JS 解析 JSON 时会静默舍入，
        # 预览里就会看到一个和数据库里不一样的数。转成字符串原样显示。
        return str(value)
    if isinstance(value, float) and not math.isfinite(value):
        # inf / nan 不是合法 JSON，直接返回会让整个响应 500。
        return str(value)
    return value


def list_tables(path: Path) -> list[dict[str, Any]]:
    """列出所有用户表和视图（跳过 sqlite_ 内部表）。"""
    with _connect(path) as conn:
        try:
            rows = conn.execute(
                "SELECT name, type FROM sqlite_master "
                "WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' "
                "ORDER BY type, name"
            ).fetchall()
        except sqlite3.DatabaseError as exc:
            raise SqliteReadError(f"这不是一个可读的 SQLite 数据库：{exc}") from exc

        tables: list[dict[str, Any]] = []
        for name, kind in rows:
            try:
                count = conn.execute(
                    f"SELECT COUNT(*) FROM {_quote_identifier(name)}"  # noqa: S608
                ).fetchone()[0]
            except sqlite3.DatabaseError:
                # 视图可能依赖缺失的表，或者慢到超出时间预算——读不出行数不该让整个
                # 清单失败，留空即可。
                count = None
            tables.append({"name": name, "type": kind, "row_count": count})
        return tables


def read_table(path: Path, table: str, *, offset: int, limit: int) -> dict[str, Any]:
    """读某张表的一页数据，附带它的建表语句。"""
    limit = max(1, min(limit, MAX_ROWS))
    offset = max(0, offset)
    with _connect(path) as conn:
        try:
            found = conn.execute(
                "SELECT name, sql FROM sqlite_master "
                "WHERE type IN ('table', 'view') AND name = ?",
                (table,),
            ).fetchone()
        except sqlite3.DatabaseError as exc:
            raise SqliteReadError(f"这不是一个可读的 SQLite 数据库：{exc}") from exc
        if found is None:
            raise SqliteReadError(f"数据库里没有这张表：{table}")

        quoted = _quote_identifier(found[0])
        try:
            total = conn.execute(f"SELECT COUNT(*) FROM {quoted}").fetchone()[0]  # noqa: S608
            cursor = conn.execute(
                f"SELECT * FROM {quoted} LIMIT ? OFFSET ?",  # noqa: S608
                (limit, offset),
            )
            columns = [description[0] for description in cursor.description or ()]
            rows = [[_cell(value) for value in row] for row in cursor.fetchall()]
        except sqlite3.DatabaseError as exc:
            raise SqliteReadError(f"读取失败：{exc}") from exc

        return {
            "table": found[0],
            "create_sql": found[1] or "",
            "columns": columns,
            "rows": rows,
            "total": total,
            "offset": offset,
            "limit": limit,
        }
