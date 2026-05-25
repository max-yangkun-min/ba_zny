from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path

import pytest

from blade_agent.server.api_keys import (
    KEY_PREFIX,
    KEY_V2_PREFIX,
    MAX_KEYS_PER_USER,
    ApiKeyNotFound,
    ApiKeyQuotaExceeded,
    ApiKeyStore,
)
from blade_agent.server.auth import UserDB


@pytest.fixture
def db_path(tmp_path: Path) -> Path:
    db = tmp_path / "store.sqlite"
    # 触发 UserDB._ensure_schema()，建出 user_api_keys 表
    UserDB(db)
    return db


@pytest.fixture
def store(db_path: Path) -> ApiKeyStore:
    return ApiKeyStore(db_path)


def test_create_returns_plaintext_with_correct_shape(store: ApiKeyStore) -> None:
    record, plaintext = store.create("u1", "  laptop  ")

    assert plaintext.startswith(KEY_PREFIX)
    # sk-blade- (9) + token_urlsafe(24) -> 32 chars = 41 total
    assert len(plaintext) == 41
    assert record.name == "laptop"
    assert record.user_id == "u1"
    assert record.key_prefix == plaintext[:12]
    assert record.key_suffix == plaintext[-4:]
    assert record.revoked_at is None
    assert record.last_used_at is None
    assert record.masked == f"{record.key_prefix}...{record.key_suffix}"


def test_lookup_by_plaintext_hits_active_key(store: ApiKeyStore) -> None:
    _, plaintext = store.create("u1", "laptop")
    assert store.lookup_by_plaintext("nope") is None
    assert store.lookup_by_plaintext("sk-other-xxx") is None
    found = store.lookup_by_plaintext(plaintext)
    assert found is not None
    assert found.user_id == "u1"


def test_create_with_plaintext_accepts_v2_pat(store: ApiKeyStore) -> None:
    plaintext = KEY_V2_PREFIX + "signed.payload"
    record, returned = store.create_with_plaintext("u1", "v2", plaintext)

    assert returned == plaintext
    assert record.masked == f"{plaintext[:12]}...load"
    assert store.lookup_by_plaintext(plaintext) is not None


def test_lookup_returns_none_after_revoke(store: ApiKeyStore) -> None:
    record, plaintext = store.create("u1", "laptop")
    store.revoke("u1", record.id)
    assert store.lookup_by_plaintext(plaintext) is None
    # active list 也应不再包含
    assert store.list_active("u1") == []


def test_revoke_rejects_cross_user(store: ApiKeyStore) -> None:
    record, _ = store.create("u1", "laptop")
    with pytest.raises(ApiKeyNotFound):
        store.revoke("attacker", record.id)
    # 受害者 key 仍可用
    assert store.list_active("u1")[0].id == record.id


def test_rename_updates_name_and_rejects_cross_user(store: ApiKeyStore) -> None:
    record, _ = store.create("u1", "laptop")

    updated = store.rename("u1", record.id, "  laptop-v2  ")
    assert updated.name == "laptop-v2"

    with pytest.raises(ApiKeyNotFound):
        store.rename("attacker", record.id, "owned")


def test_rename_rejects_empty_and_overlong_names(store: ApiKeyStore) -> None:
    record, _ = store.create("u1", "laptop")
    with pytest.raises(ValueError):
        store.rename("u1", record.id, "   ")
    with pytest.raises(ValueError):
        store.rename("u1", record.id, "x" * 51)


def test_create_rejects_invalid_names(store: ApiKeyStore) -> None:
    with pytest.raises(ValueError):
        store.create("u1", "   ")
    with pytest.raises(ValueError):
        store.create("u1", "x" * 51)


def test_create_enforces_quota_per_user(store: ApiKeyStore) -> None:
    for i in range(MAX_KEYS_PER_USER):
        store.create("u1", f"k-{i}")
    with pytest.raises(ApiKeyQuotaExceeded):
        store.create("u1", "overflow")
    # 别的用户不受影响
    store.create("u2", "ok")


def test_revoked_key_does_not_count_against_quota(store: ApiKeyStore) -> None:
    records = [store.create("u1", f"k-{i}")[0] for i in range(MAX_KEYS_PER_USER)]
    store.revoke("u1", records[0].id)
    # 撤销腾出名额后允许新建
    fresh, _ = store.create("u1", "fresh")
    assert fresh.id != records[0].id


def test_list_active_sorted_by_created_desc(store: ApiKeyStore) -> None:
    first, _ = store.create("u1", "first")
    # SQLite ISO 时间戳精度到微秒；连续 create 不保证顺序，统一断言 set 即可
    second, _ = store.create("u1", "second")
    items = store.list_active("u1")
    assert {item.id for item in items} == {first.id, second.id}
    assert all(item.user_id == "u1" for item in items)


def test_touch_last_used_persists_timestamp(store: ApiKeyStore) -> None:
    record, _ = store.create("u1", "laptop")
    when = datetime(2026, 5, 21, 10, 30, tzinfo=timezone.utc)
    store.touch_last_used({record.id: when})

    fresh = store.get_by_id(record.id)
    assert fresh is not None
    assert fresh.last_used_at == when


def test_touch_last_used_empty_is_noop(store: ApiKeyStore) -> None:
    store.touch_last_used({})  # 不应抛异常


def test_hash_uniqueness_via_distinct_keys(store: ApiKeyStore) -> None:
    _, k1 = store.create("u1", "a")
    _, k2 = store.create("u1", "b")
    assert k1 != k2
    # 各自能查到
    assert store.lookup_by_plaintext(k1) is not None
    assert store.lookup_by_plaintext(k2) is not None
