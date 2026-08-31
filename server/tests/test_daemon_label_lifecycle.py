"""电脑名字（label）的来源与生命周期。

label 有两个写入方：daemon 重连时按 hostname 自动推导，以及用户改名。
两者写同一列，所以要过同一套约束；而且自动推导不能把用户改过的名字冲掉——
冲掉的话改名等于没生效，按显示的名字寻址会开始 404。
"""

from __future__ import annotations

from pathlib import Path

import pytest

from blade_agent.server.daemon_store import DaemonStore, label_from_hostname


def _reset_db_cache() -> None:
    from blade_agent.server import db as db_module

    db_module.dispose_all()


@pytest.fixture()
def store(tmp_path: Path) -> DaemonStore:
    _reset_db_cache()
    return DaemonStore(tmp_path / "sessions.db")


@pytest.mark.parametrize(
    ("hostname", "expected"),
    [
        ("mac-studio", "mac-studio"),
        ("office/mac", "office-mac"),
        ("office\\mac", "office-mac"),
        ("mac\x1b[31mlab", "mac[31mlab"),
        ("mac\nlab", "maclab"),
        ("  mac  ", "mac"),
        ("老王的 Mac", "老王的 Mac"),
    ],
    ids=["plain", "slash", "backslash", "escape", "newline", "spaces", "chinese"],
)
def test_label_from_hostname_applies_the_same_rules_as_rename(
    hostname: str, expected: str
) -> None:
    assert label_from_hostname(hostname) == expected


def test_new_instance_gets_a_sanitized_label(store: DaemonStore) -> None:
    """hostname 来自 WebSocket 查询参数，是外部输入，不能原样进 label。"""
    instance = store.upsert_instance("u1", "m1", hostname="office/mac")
    assert instance.label == "office-mac"
    assert instance.hostname == "office/mac"  # 原值仍留在 hostname 列


def test_reconnect_tracks_hostname_while_the_name_is_automatic(store: DaemonStore) -> None:
    store.upsert_instance("u1", "m1", hostname="old-name")
    updated = store.upsert_instance("u1", "m1", hostname="new-name")
    assert updated.label == "new-name"


def test_reconnect_does_not_clobber_a_renamed_computer(store: DaemonStore) -> None:
    """改名之后重连一次就被冲回去的话，按显示的名字寻址会开始 404。"""
    instance = store.upsert_instance("u1", "m1", hostname="mac-studio")
    store.update_label(instance.id, "u1", "老王的 Mac")

    after = store.upsert_instance("u1", "m1", hostname="mac-studio")
    assert after.label == "老王的 Mac"

    # hostname 变了也不该夺回名字的控制权
    renamed_host = store.upsert_instance("u1", "m1", hostname="mac-studio-2")
    assert renamed_host.label == "老王的 Mac"
    assert renamed_host.hostname == "mac-studio-2"


def test_instance_without_hostname_falls_back_to_machine_id(store: DaemonStore) -> None:
    instance = store.upsert_instance("u1", "m1")
    assert instance.label == "m1"


def test_hostname_that_sanitizes_to_empty_falls_back(store: DaemonStore) -> None:
    instance = store.upsert_instance("u1", "m1", hostname="\x00\x01")
    assert instance.label == "m1"


def test_legacy_row_without_a_hostname_lets_the_first_one_claim_the_name(
    store: DaemonStore,
) -> None:
    """老 schema 留下的行没记过 hostname，它的 label 本来就是当年自动登记的。"""
    import sqlalchemy as sa

    from blade_agent.server.db_models import DaemonInstanceRow

    instance = store.upsert_instance("u1", "m1", hostname="mac-studio")
    with store._session() as s:  # noqa: SLF001
        s.execute(
            sa.update(DaemonInstanceRow)
            .where(DaemonInstanceRow.id == instance.id)
            .values(hostname=None, label="Legacy Mac")
        )
        s.commit()

    after = store.upsert_instance("u1", "m1", hostname="real-host")
    assert after.label == "real-host"


def test_instances_are_listed_in_a_stable_order(store: DaemonStore) -> None:
    """按接入时间排，不按最后在线时间。

    按 last_seen_at 排的话，谁上下线一次列表就重排，用户刷新一次页面顺序就变了。
    """
    first = store.upsert_instance("u1", "m1", hostname="first")
    second = store.upsert_instance("u1", "m2", hostname="second")
    third = store.upsert_instance("u1", "m3", hostname="third")
    expected = [first.id, second.id, third.id]

    assert [i.id for i in store.list_instances("u1")] == expected

    # 让中间那台"刚刚在线"——按 last_seen_at 排的话它会跳到最前面
    store.touch_heartbeat(second.id)
    assert [i.id for i in store.list_instances("u1")] == expected

    # 第一台也动一下，顺序仍然不变
    store.touch_heartbeat(first.id)
    assert [i.id for i in store.list_instances("u1")] == expected
