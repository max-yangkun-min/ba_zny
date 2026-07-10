"""测试 SessionIndex 的置顶能力（is_pinned / pinned_at / list 排序）。"""

from __future__ import annotations

import sqlite3
import time
from pathlib import Path

from blade_agent.host.sessions import SessionIndex


def _new_index(tmp_path: Path) -> SessionIndex:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    return SessionIndex(workspace)


def test_set_pinned_true_then_false_round_trip(tmp_path: Path) -> None:
    index = _new_index(tmp_path)
    index.create("a", "intent-a", user_id="u1")

    info = index.set_pinned("a", True)
    assert info is not None
    assert info.is_pinned is True
    assert info.pinned_at is not None

    info2 = index.set_pinned("a", False)
    assert info2 is not None
    assert info2.is_pinned is False
    assert info2.pinned_at is None


def test_set_pinned_unknown_session_returns_none(tmp_path: Path) -> None:
    index = _new_index(tmp_path)
    assert index.set_pinned("missing", True) is None


def test_list_orders_pinned_first_then_recently_pinned(tmp_path: Path) -> None:
    index = _new_index(tmp_path)
    index.create("old-pinned", "old", user_id="u1")
    index.create("normal-1", "normal one", user_id="u1")
    index.create("recent-pinned", "recent", user_id="u1")
    index.create("normal-2", "normal two", user_id="u1")

    index.set_pinned("old-pinned", True)
    # 让 pinned_at 之间产生肉眼可分辨的差距，避免相同时间戳让排序不稳定。
    time.sleep(0.01)
    index.set_pinned("recent-pinned", True)

    rows = index.list(user_id="u1")
    ids = [row.id for row in rows]
    # 先置顶组（按 pinned_at DESC），再普通组（按 created_at DESC）。
    assert ids[0] == "recent-pinned"
    assert ids[1] == "old-pinned"
    assert set(ids[2:]) == {"normal-1", "normal-2"}


def test_list_after_unpin_returns_to_time_group(tmp_path: Path) -> None:
    index = _new_index(tmp_path)
    index.create("a", "alpha", user_id="u1")
    index.create("b", "beta", user_id="u1")
    index.set_pinned("a", True)

    pinned_first = [row.id for row in index.list(user_id="u1")]
    assert pinned_first[0] == "a"

    index.set_pinned("a", False)
    after_unpin = [row.id for row in index.list(user_id="u1")]
    # 取消置顶后回到时间倒序：b 比 a 后建，排在前。
    assert after_unpin[0] == "b"


def test_legacy_db_without_pinned_columns_migrates_on_open(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    db_path = workspace / ".sessions.db"

    conn = sqlite3.connect(str(db_path))
    conn.execute(
        """
        CREATE TABLE sessions (
            id TEXT PRIMARY KEY,
            intent TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'created',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            plan_summary TEXT
        )
        """
    )
    now = "2026-05-09T00:00:00+00:00"
    conn.execute(
        "INSERT INTO sessions (id, intent, status, created_at, updated_at) "
        "VALUES (?, ?, ?, ?, ?)",
        ("legacy", "legacy intent", "created", now, now),
    )
    conn.commit()
    conn.close()

    index = SessionIndex(workspace)
    raw = sqlite3.connect(str(db_path))
    cols = {row[1] for row in raw.execute("PRAGMA table_info(sessions)").fetchall()}
    raw.close()
    assert "is_pinned" in cols
    assert "pinned_at" in cols

    info = index.get("legacy")
    assert info is not None
    assert info.is_pinned is False
    assert info.pinned_at is None


def test_list_pinned_does_not_change_updated_at(tmp_path: Path) -> None:
    """置顶不应影响 updated_at——否则会让对话在时间分组里跳来跳去。"""
    index = _new_index(tmp_path)
    info = index.create("a", "intent-a", user_id="u1")
    original_updated = info.updated_at

    refreshed = index.set_pinned("a", True)
    assert refreshed is not None
    assert refreshed.updated_at == original_updated
