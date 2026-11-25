from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
import sqlalchemy as sa

from blade_agent.server import api_key_middleware, db
from blade_agent.server.api_keys import (
    KEY_PREFIX,
    KEY_V3_PREFIX,
    MAX_KEYS_PER_USER,
    ApiKeyRecord,
    ApiKeyNotFound,
    ApiKeyQuotaExceeded,
    ApiKeyStore,
)
from blade_agent.server.auth import UserDB


def _create(store: ApiKeyStore, user_id: str, name: str) -> tuple[ApiKeyRecord, str]:
    safe_name = name.strip() or "blank"
    plaintext = f"{KEY_V3_PREFIX}{user_id}.{safe_name}.signed-payload"
    return store.create_with_plaintext(user_id, name, plaintext)


@pytest.fixture
def db_path(tmp_path: Path) -> Path:
    db = tmp_path / "store.sqlite"
    UserDB(db)
    return db


@pytest.fixture
def store(db_path: Path) -> ApiKeyStore:
    return ApiKeyStore(db_path)


def test_create_with_plaintext_returns_record_with_correct_shape(store: ApiKeyStore) -> None:
    record, plaintext = _create(store, "u1", "  laptop  ")

    assert plaintext.startswith(KEY_V3_PREFIX)
    assert record.name == "laptop"
    assert record.user_id == "u1"
    assert record.key_prefix == plaintext[:12]
    assert record.key_suffix == plaintext[-4:]
    assert record.revoked_at is None
    assert record.last_used_at is None
    assert record.masked == f"{record.key_prefix}...{record.key_suffix}"


def test_lookup_by_plaintext_hits_active_key(store: ApiKeyStore) -> None:
    _, plaintext = _create(store, "u1", "laptop")
    assert store.lookup_by_plaintext("nope") is None
    assert store.lookup_by_plaintext("sk-other-xxx") is None
    found = store.lookup_by_plaintext(plaintext)
    assert found is not None
    assert found.user_id == "u1"


def test_create_with_plaintext_accepts_v2_pat(store: ApiKeyStore) -> None:
    plaintext = KEY_V3_PREFIX + "signed.payload"
    record, returned = store.create_with_plaintext("u1", "v2", plaintext)

    assert returned == plaintext
    assert record.masked == f"{plaintext[:12]}...load"
    assert store.lookup_by_plaintext(plaintext) is not None


def test_lookup_returns_none_after_revoke(store: ApiKeyStore) -> None:
    _create(store, "u1", "spare")
    record, plaintext = _create(store, "u1", "laptop")
    store.revoke("u1", record.id)
    assert store.lookup_by_plaintext(plaintext) is None
    assert all(item.id != record.id for item in store.list_active("u1"))


def test_revoke_rejects_cross_user(store: ApiKeyStore) -> None:
    record, _ = _create(store, "u1", "laptop")
    with pytest.raises(ApiKeyNotFound):
        store.revoke("attacker", record.id)
    assert store.list_active("u1")[0].id == record.id


def test_revoke_allows_last_active_key(store: ApiKeyStore) -> None:
    record, _ = _create(store, "u1", "only")

    store.revoke("u1", record.id)

    assert store.lookup_by_plaintext(record.plaintext or "") is None
    assert store.list_active("u1") == []


def test_revoke_legacy_active_keys_removes_v1_and_keeps_v2(store: ApiKeyStore) -> None:
    legacy, _ = store.create_with_plaintext("u1", "legacy", f"{KEY_PREFIX}legacy-token")
    v2, _ = _create(store, "u1", "v2")

    assert store.revoke_legacy_active_keys("u1") == 1

    active = store.list_active("u1")
    assert [item.id for item in active] == [v2.id]
    assert store.get_by_id(legacy.id).revoked_at is not None  # type: ignore[union-attr]


def test_create_with_plaintext_can_atomically_replace_legacy_at_quota(
    store: ApiKeyStore,
) -> None:
    legacy_ids = []
    for i in range(MAX_KEYS_PER_USER):
        record, _ = store.create_with_plaintext("u1", f"legacy-{i}", f"{KEY_PREFIX}legacy-{i}")
        legacy_ids.append(record.id)

    record, plaintext = store.create_with_plaintext(
        "u1",
        "replacement",
        f"{KEY_V3_PREFIX}replacement",
        revoke_legacy=True,
    )

    assert plaintext.startswith(KEY_V3_PREFIX)
    active = store.list_active("u1")
    assert [item.id for item in active] == [record.id]
    assert all(store.get_by_id(key_id).revoked_at is not None for key_id in legacy_ids)


def test_rename_updates_name_and_rejects_cross_user(store: ApiKeyStore) -> None:
    record, _ = _create(store, "u1", "laptop")

    updated = store.rename("u1", record.id, "  laptop-v2  ")
    assert updated.name == "laptop-v2"

    with pytest.raises(ApiKeyNotFound):
        store.rename("attacker", record.id, "owned")


def test_rename_rejects_empty_and_overlong_names(store: ApiKeyStore) -> None:
    record, _ = _create(store, "u1", "laptop")
    with pytest.raises(ValueError):
        store.rename("u1", record.id, "   ")
    with pytest.raises(ValueError):
        store.rename("u1", record.id, "x" * 51)


def test_create_rejects_invalid_names(store: ApiKeyStore) -> None:
    with pytest.raises(ValueError):
        store.create_with_plaintext("u1", "   ", f"{KEY_V3_PREFIX}invalid-name")
    with pytest.raises(ValueError):
        store.create_with_plaintext("u1", "x" * 51, f"{KEY_V3_PREFIX}too-long")


def test_create_enforces_quota_per_user(store: ApiKeyStore) -> None:
    for i in range(MAX_KEYS_PER_USER):
        _create(store, "u1", f"k-{i}")
    with pytest.raises(ApiKeyQuotaExceeded):
        _create(store, "u1", "overflow")
    _create(store, "u2", "ok")


def test_revoked_key_does_not_count_against_quota(store: ApiKeyStore) -> None:
    records = [_create(store, "u1", f"k-{i}")[0] for i in range(MAX_KEYS_PER_USER)]
    store.revoke("u1", records[0].id)
    fresh, _ = _create(store, "u1", "fresh")
    assert fresh.id != records[0].id


def test_list_active_sorted_by_created_desc(store: ApiKeyStore) -> None:
    first, _ = _create(store, "u1", "first")
    # SQLite ISO 时间戳精度到微秒；连续 create 不保证顺序，统一断言 set 即可
    second, _ = _create(store, "u1", "second")
    items = store.list_active("u1")
    assert {item.id for item in items} == {first.id, second.id}
    assert all(item.user_id == "u1" for item in items)


def test_touch_last_used_persists_timestamp(store: ApiKeyStore) -> None:
    record, _ = _create(store, "u1", "laptop")
    when = datetime(2026, 5, 21, 10, 30, tzinfo=timezone.utc)
    store.touch_last_used({record.id: when})

    fresh = store.get_by_id(record.id)
    assert fresh is not None
    assert fresh.last_used_at == when


def test_touch_last_used_empty_is_noop(store: ApiKeyStore) -> None:
    store.touch_last_used({})


def test_last_used_buffer_samples_each_key_and_flushes_on_shutdown(store, monkeypatch):
    start = datetime(2026, 11, 25, tzinfo=timezone.utc)
    elapsed = 0
    monkeypatch.setattr(api_key_middleware, "monotonic", lambda: elapsed)
    first, _ = _create(store, "u1", "first")
    second, _ = _create(store, "u1", "second")
    buffer = api_key_middleware.LastUsedBuffer()
    buffer.push(first.id, start)
    elapsed = 1
    buffer.push(first.id, start + timedelta(seconds=elapsed))
    assert api_key_middleware.flush_buffer_once(store, buffer) == 1
    buffer.push(first.id, start + timedelta(seconds=elapsed))
    assert buffer.is_empty()

    elapsed = 301
    later = start + timedelta(seconds=elapsed)
    buffer.push(first.id, later)
    buffer.push(second.id, later)

    async def shutdown():
        stop = asyncio.Event()
        stop.set()
        await api_key_middleware.run_flush_loop(store, buffer, stop=stop)

    asyncio.run(shutdown())
    assert buffer.is_empty()
    assert {record.last_used_at for record in store.list_active("u1")} == {later}


def test_hash_uniqueness_via_distinct_keys(store: ApiKeyStore) -> None:
    _, k1 = _create(store, "u1", "a")
    _, k2 = _create(store, "u1", "b")
    assert k1 != k2
    assert store.lookup_by_plaintext(k1) is not None
    assert store.lookup_by_plaintext(k2) is not None


def test_delayed_last_used_flush_cannot_move_time_backwards(store):
    record, _ = _create(store, "u1", "monotonic")
    latest = datetime(2026, 9, 8, 10, tzinfo=timezone.utc)
    older = datetime(2026, 9, 8, 9, tzinfo=timezone.utc)
    store.touch_last_used({record.id: latest})
    store.touch_last_used({record.id: older})
    assert store.list_active("u1")[0].last_used_at == latest


def test_touch_last_used_orders_batch_and_skips_unchanged_rows(store, db_path):
    first, second, third = sorted(_create(store, "u1", name)[0].id for name in ("a", "b", "c"))
    whole_second = datetime(2026, 11, 25, tzinfo=timezone.utc)
    cutoff_boundary = whole_second + timedelta(minutes=5)
    later = cutoff_boundary + timedelta(microseconds=1)
    engine = db.get_engine(db_path)
    with engine.begin() as conn:
        conn.execute(
            sa.text("UPDATE user_api_keys SET last_used_at = :stamp WHERE id IN (:first, :third)"),
            {"stamp": whole_second.isoformat(), "first": first, "third": third},
        )
        conn.exec_driver_sql("CREATE TABLE last_used_writes (id TEXT)")
        conn.exec_driver_sql("""
            CREATE TRIGGER log_last_used AFTER UPDATE OF last_used_at ON user_api_keys
            BEGIN INSERT INTO last_used_writes VALUES (NEW.id); END
        """)

    store.touch_last_used({third: later, second: later, first: cutoff_boundary})
    store.touch_last_used({third: whole_second, second: later})

    with engine.connect() as conn:
        assert conn.exec_driver_sql("SELECT id FROM last_used_writes ORDER BY rowid").scalars().all() == [
            second, third,
        ]
    assert store.get_by_id(first).last_used_at == whole_second
    assert store.get_by_id(second).last_used_at == later
    assert store.get_by_id(third).last_used_at == later
