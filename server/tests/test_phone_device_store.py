"""手机设备台账与用户级接入密钥。

覆盖的是产品语义：密钥属于用户、不轮换、可作废；设备按 serial 认身份；
同名不互相顶掉；会话绑定独占。
"""

from __future__ import annotations

from pathlib import Path

import pytest

from blade_agent.server.phone_device_store import (
    KEY_PREFIX,
    PhoneDeviceStore,
    safe_label,
)


def _reset_db_cache() -> None:
    from blade_agent.server import db as db_module

    db_module.dispose_all()


@pytest.fixture()
def store(tmp_path: Path) -> PhoneDeviceStore:
    _reset_db_cache()
    return PhoneDeviceStore(tmp_path / "sessions.db")


def _claim(store: PhoneDeviceStore, key: str, *, serial: str = "SN-1", label: str = "Pixel 8"):
    return store.claim_device(
        key, serial=serial, label=label, model=label, android_version="15"
    )


# ------------------------------------------------------------------ 密钥


def test_key_is_created_once_and_never_rotated(store: PhoneDeviceStore) -> None:
    first = store.get_or_create_key("u1")
    assert first.startswith(KEY_PREFIX)

    # 每次打开设置页都会取一次；重新生成会让已配好的手机集体掉线。
    assert store.get_or_create_key("u1") == first
    assert store.get_or_create_key("u1") == first


def test_key_is_per_user(store: PhoneDeviceStore) -> None:
    assert store.get_or_create_key("u1") != store.get_or_create_key("u2")


def test_verify_key_maps_to_user(store: PhoneDeviceStore) -> None:
    key = store.get_or_create_key("u1")
    assert store.verify_key(key) == "u1"
    assert store.verify_key("pk_nope") is None
    assert store.verify_key("") is None


def test_reset_key_invalidates_old_one(store: PhoneDeviceStore) -> None:
    old = store.get_or_create_key("u1")
    new = store.reset_key("u1")

    assert new != old
    assert store.verify_key(old) is None
    assert store.verify_key(new) == "u1"


def test_revoke_key_then_get_creates_a_new_one(store: PhoneDeviceStore) -> None:
    """作废后设置页还能看到一把新钥匙——否则用户就没有办法再接入手机。"""
    old = store.get_or_create_key("u1")
    store.revoke_key("u1")
    assert store.verify_key(old) is None

    fresh = store.get_or_create_key("u1")
    assert fresh != old
    assert store.verify_key(fresh) == "u1"


def test_revoke_keeps_devices(store: PhoneDeviceStore) -> None:
    """作废的是钥匙，不是设备记录：换钥匙后手机重连应复用同一行。"""
    key = store.get_or_create_key("u1")
    device = _claim(store, key)
    store.revoke_key("u1")

    assert store.list_devices("u1") == [device]


# ------------------------------------------------------------------ 设备


def test_claim_creates_device_on_first_connect(store: PhoneDeviceStore) -> None:
    key = store.get_or_create_key("u1")
    device = _claim(store, key)

    assert device is not None
    assert device.serial == "SN-1"
    assert device.user_id == "u1"
    assert device.label == "Pixel 8"


def test_claim_with_bad_key_registers_nothing(store: PhoneDeviceStore) -> None:
    assert _claim(store, "pk_wrong") is None
    assert store.list_devices("u1") == []


def test_claim_requires_serial(store: PhoneDeviceStore) -> None:
    key = store.get_or_create_key("u1")
    assert (
        store.claim_device(key, serial="  ", label="x", model=None, android_version=None)
        is None
    )


def test_same_model_gets_distinct_labels(store: PhoneDeviceStore) -> None:
    key = store.get_or_create_key("u1")
    first = _claim(store, key, serial="SN-A", label="Pixel 8")
    second = _claim(store, key, serial="SN-B", label="Pixel 8")

    assert first is not None and second is not None
    assert first.label == "Pixel 8"
    assert second.label == "Pixel 8 (2)"


def test_same_serial_reuses_row_and_keeps_label(store: PhoneDeviceStore) -> None:
    key = store.get_or_create_key("u1")
    first = _claim(store, key, serial="SN-A", label="Pixel 8")
    again = _claim(store, key, serial="SN-A", label="Pixel 9 Pro")

    assert first is not None and again is not None
    assert first.id == again.id
    assert again.label == "Pixel 8", "重连不应把用户起的名字改回机型名"
    assert len(store.list_devices("u1")) == 1


def test_same_serial_under_different_users_are_separate_rows(
    store: PhoneDeviceStore,
) -> None:
    """同一台手机换账号接入：两个用户各有一行，互不可见。"""
    k1 = store.get_or_create_key("u1")
    k2 = store.get_or_create_key("u2")
    d1 = _claim(store, k1, serial="SN-X")
    d2 = _claim(store, k2, serial="SN-X")

    assert d1 is not None and d2 is not None
    assert d1.id != d2.id
    assert [d.id for d in store.list_devices("u1")] == [d1.id]
    assert [d.id for d in store.list_devices("u2")] == [d2.id]


# ------------------------------------------------------------------ 会话绑定


def test_session_binding_is_exclusive(store: PhoneDeviceStore) -> None:
    key = store.get_or_create_key("u1")
    device = _claim(store, key)
    assert device is not None

    bound = store.set_session(device.id, "u1", "s1")
    assert bound is not None and bound.session_id == "s1"
    assert store.is_enabled_for(device.id, "s1")

    moved = store.set_session(device.id, "u1", "s2")
    assert moved is not None and moved.session_id == "s2"
    assert not store.is_enabled_for(device.id, "s1")


def test_session_delete_unbinds_but_keeps_device(store: PhoneDeviceStore) -> None:
    key = store.get_or_create_key("u1")
    device = _claim(store, key)
    assert device is not None
    store.set_session(device.id, "u1", "s1")

    assert store.delete_by_session("s1") == 1
    remaining = store.get_device(device.id, "u1")
    assert remaining is not None
    assert remaining.session_id is None


def test_cross_user_cannot_see_or_touch(store: PhoneDeviceStore) -> None:
    key = store.get_or_create_key("u1")
    device = _claim(store, key)
    assert device is not None

    assert store.get_device(device.id, "u2") is None
    assert store.set_session(device.id, "u2", "s1") is None
    assert store.delete_device(device.id, "u2") is False
    assert store.delete_device(device.id, "u1") is True


def test_safe_label_strips_control_and_slashes() -> None:
    assert safe_label("Pixel/8\x1b", "fallback") == "Pixel-8"
    assert safe_label("   ", "fallback") == "fallback"


# ------------------------------------------------------------------ adb 密钥


def test_adb_keypair_is_generated_once_and_reused(tmp_path: Path) -> None:
    """手机认的是这把 key。轮换等于让手机上已有的授权失效。

    用户下次连手机时会看到一个"是否允许 USB 调试"的弹窗，而他什么都没改过。
    """
    store = PhoneDeviceStore(tmp_path / "s.db")
    first = store.get_or_create_adb_keypair("u1")
    second = store.get_or_create_adb_keypair("u1")
    assert first == second


def test_adb_keypair_is_per_user(tmp_path: Path) -> None:
    """跨用户共用一个 key 等于把 A 的手机授权借给 B。"""
    store = PhoneDeviceStore(tmp_path / "s.db")
    assert store.get_or_create_adb_keypair("u1") != store.get_or_create_adb_keypair("u2")


def test_adb_keypair_uses_the_format_adb_accepts(tmp_path: Path) -> None:
    """私钥必须是 PKCS#1，公钥必须带 adb 自己的魔数头。

    格式错了不会有任何报错：手机那头表现为"点了允许但一直连不上"。
    """
    import base64

    store = PhoneDeviceStore(tmp_path / "s.db")
    private_pem, public_b64 = store.get_or_create_adb_keypair("u1")
    assert private_pem.startswith("-----BEGIN RSA PRIVATE KEY-----")
    assert base64.b64decode(public_b64).startswith(b"AndroidPubKey")
