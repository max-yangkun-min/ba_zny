from __future__ import annotations

from blade_agent.host import db
from blade_agent.host.sessions import SessionIndex, SessionStatus


def _create(index: SessionIndex, session_id: str, *, status: SessionStatus, user_id: str) -> None:
    index.create(session_id, f"intent {session_id}", user_id=user_id)
    index.update_status(session_id, status)


def test_console_query_filters_paginates_in_sql_and_keeps_live_first(tmp_path) -> None:
    index = SessionIndex(tmp_path)
    _create(index, "done", status=SessionStatus.COMPLETED, user_id="u1")
    _create(index, "live", status=SessionStatus.RUNNING, user_id="u1")
    _create(index, "other", status=SessionStatus.RUNNING, user_id="u2")

    page = index.list_console(
        user_id=None,
        q=None,
        owner_user_ids=set(),
        run_state=None,
        live_session_ids={"live"},
        limit=1,
        offset=0,
    )
    assert [session.id for session in page] == ["live"]
    assert index.count_console(
        user_id="u1",
        q=None,
        owner_user_ids=set(),
        run_state="stale",
        live_session_ids={"live"},
    ) == 0
    assert index.count_console(
        user_id="u1",
        q="done",
        owner_user_ids=set(),
        run_state="completed",
        live_session_ids={"live"},
    ) == 1


def test_console_running_state_includes_persisted_stale_rows(tmp_path) -> None:
    index = SessionIndex(tmp_path)
    _create(index, "live", status=SessionStatus.RUNNING, user_id="u1")
    _create(index, "stale", status=SessionStatus.CREATED, user_id="u1")
    _create(index, "done", status=SessionStatus.COMPLETED, user_id="u1")

    page = index.list_console(
        user_id="u1",
        q=None,
        owner_user_ids=set(),
        run_state="running",
        live_session_ids={"live"},
        limit=20,
        offset=0,
    )
    assert {session.id for session in page} == {"live", "stale"}
    assert index.count_console(
        user_id="u1",
        q=None,
        owner_user_ids=set(),
        run_state="running",
        live_session_ids={"live"},
    ) == 2


def test_console_query_indexes_are_created_for_existing_sqlite_tables(tmp_path) -> None:
    index = SessionIndex(tmp_path)
    del index
    engine = db.get_engine(tmp_path / ".sessions.db")
    with engine.connect() as conn:
        names = {
            str(row[1])
            for row in conn.exec_driver_sql("PRAGMA index_list(sessions)")
        }
        user_plan = conn.exec_driver_sql(
            "EXPLAIN QUERY PLAN SELECT id FROM sessions "
            "WHERE user_id = ? ORDER BY updated_at DESC LIMIT 20",
            ("u1",),
        ).fetchall()
        status_plan = conn.exec_driver_sql(
            "EXPLAIN QUERY PLAN SELECT id FROM sessions "
            "WHERE status = ? ORDER BY updated_at DESC LIMIT 20",
            (SessionStatus.RUNNING.value,),
        ).fetchall()
    assert {"idx_sessions_user_updated", "idx_sessions_status_updated"} <= names
    assert any("idx_sessions_user_updated" in str(row[-1]) for row in user_plan)
    assert any("idx_sessions_status_updated" in str(row[-1]) for row in status_plan)


def test_console_query_does_not_invoke_legacy_filesystem_checker(tmp_path) -> None:
    checked: list[str] = []
    index = SessionIndex(tmp_path, legacy_checker=lambda sid: checked.append(sid) or True)
    _create(index, "session", status=SessionStatus.COMPLETED, user_id="u1")
    index.list_console(
        user_id="u1",
        q=None,
        owner_user_ids=set(),
        run_state=None,
        live_session_ids=set(),
        limit=20,
        offset=0,
    )
    assert checked == []


def test_console_query_preserves_unicode_case_insensitive_search(tmp_path) -> None:
    index = SessionIndex(tmp_path)
    _create(index, "greek", status=SessionStatus.COMPLETED, user_id="u1")
    index.update_intent("greek", "Αρχείο")

    page = index.list_console(
        user_id="u1",
        q="αρχ",
        owner_user_ids=set(),
        run_state=None,
        live_session_ids=set(),
        limit=20,
        offset=0,
    )
    assert [session.id for session in page] == ["greek"]
