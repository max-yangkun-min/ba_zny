from blade_agent.host.sessions import SessionIndex
from blade_agent.host.sessions._index_migrations import ensure_sqlite_legacy_columns


def test_initiator_is_recorded_once_and_round_trips(tmp_path):
    index = SessionIndex(tmp_path)
    index.create("sdk", "SDK task", user_id="u")
    index.record_initiator("sdk", "sdk")
    index.record_initiator("sdk", "ui")
    assert index.get("sdk").initiator == "sdk"
    assert index.list(user_id="u")[0].initiator == "sdk"


def test_sqlite_backfill_uses_first_root_call_and_keeps_unknown_visible(tmp_path):
    index = SessionIndex(tmp_path)
    for sid in ("sdk", "ui", "unknown"):
        index.create(sid, sid, user_id="u")
    engine = index._sessionmaker.kw["bind"]
    with engine.begin() as conn:
        conn.exec_driver_sql("ALTER TABLE sessions DROP COLUMN initiator")
        conn.exec_driver_sql("""INSERT INTO llm_call_metrics
            (id,session_id,loop_name,model,source,finished_at) VALUES
            ('1','sdk','child','model','ui','2026-01-01T00:00:00Z'),
            ('2','sdk','root','model','sdk','2026-01-01T00:01:00Z'),
            ('3','sdk','root','model','ui','2026-01-01T00:02:00Z'),
            ('4','ui','root','model','ui','2026-01-01T00:00:00Z'),
            ('5','ui','root','model','sdk','2026-01-01T00:01:00Z')""")
        ensure_sqlite_legacy_columns(conn)
    assert index.get("sdk").initiator == "sdk"
    assert index.get("ui").initiator == "ui"
    assert index.get("unknown").initiator == "unknown"
    index.record_initiator("unknown", "sdk")
    assert index.get("unknown").initiator == "unknown"
    with engine.begin() as conn:
        conn.exec_driver_sql("DELETE FROM llm_call_metrics")
        ensure_sqlite_legacy_columns(conn)
    assert index.get("sdk").initiator == "sdk"
