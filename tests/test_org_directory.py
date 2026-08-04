"""同组织可指派用户过滤：users.org_id 读写 + mock 同步 + 同组织过滤。

语义要点：org_id 空 = 未归属；空组织与空组织不算同一个组织（未归属者互不可见）。
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from blade_agent.server.auth import UserDB
from blade_agent.server.routes._org_directory import (
    same_org_users,
    sync_mock_org_ids,
)


@pytest.fixture
def db(tmp_path) -> UserDB:
    d = UserDB(tmp_path / "org-test.db")
    for sub, name in [
        ("linbiao", "林彪"),
        ("luoronghuan", "罗荣桓"),
        ("wukehua", "吴克华"),
        ("outsider", "别的组织的人"),
        ("loner", "没组织的人"),
    ]:
        d.ensure_casdoor_user(sub, name)
    return d


def _fake_auth(mock_users: list[dict]) -> SimpleNamespace:
    users = [
        SimpleNamespace(sub=u["sub"], properties=u.get("properties", {}))
        for u in mock_users
    ]
    return SimpleNamespace(config=SimpleNamespace(oauth=SimpleNamespace(mock_users=users)))


def test_set_org_ids_persists_and_reads_back(db: UserDB) -> None:
    db.set_org_ids({"linbiao": "pla", "wukehua": "pla"})
    assert db.get_by_id("linbiao").org_id == "pla"
    assert db.get_by_id("wukehua").org_id == "pla"
    # 未设置的保持空
    assert db.get_by_id("loner").org_id == ""


def test_set_org_ids_skips_unknown_users(db: UserDB) -> None:
    # 不存在的用户被静默跳过，不报错
    db.set_org_ids({"ghost": "pla", "linbiao": "pla"})
    assert db.get_by_id("linbiao").org_id == "pla"
    assert db.get_by_id("ghost") is None


def test_sync_mock_org_ids_from_properties(db: UserDB) -> None:
    auth = _fake_auth(
        [
            {"sub": "linbiao", "properties": {"org_id": "pla"}},
            {"sub": "luoronghuan", "properties": {"org_id": "pla"}},
            {"sub": "wukehua", "properties": {"org_id": "pla"}},
            {"sub": "outsider", "properties": {"org_id": "other-army"}},
            {"sub": "loner"},  # 没写 org → 保持未归属
        ]
    )
    sync_mock_org_ids(db, auth)
    assert db.get_by_id("linbiao").org_id == "pla"
    assert db.get_by_id("outsider").org_id == "other-army"
    assert db.get_by_id("loner").org_id == ""


def test_sync_mock_org_ids_reconciles_removal(db: UserDB) -> None:
    # 先把 linbiao 归到 pla，再用「去掉了 org」的配置同步 → 旧 org 被清空（全量对账）。
    db.set_org_ids({"linbiao": "pla"})
    assert db.get_by_id("linbiao").org_id == "pla"
    sync_mock_org_ids(db, _fake_auth([{"sub": "linbiao"}]))  # 配置里不再有 org
    assert db.get_by_id("linbiao").org_id == ""


def test_same_org_filters_to_same_nonempty_org(db: UserDB) -> None:
    db.set_org_ids(
        {
            "linbiao": "pla",
            "luoronghuan": "pla",
            "wukehua": "pla",
            "outsider": "other-army",
            # loner: 空
        }
    )
    result = same_org_users(db, "pla")
    ids = {r["id"] for r in result}
    # 同组织的人可见（含自己，与旧全量口径一致），别的组织和未归属的不可见
    assert ids == {"linbiao", "luoronghuan", "wukehua"}


def test_empty_org_is_not_a_shared_org(db: UserDB) -> None:
    # 未归属（空组织）→ my_org 为空直接返回空，未归属者互相看不到
    assert same_org_users(db, "") == []
    # 空组织不会把其他空组织的人拉进来
    db.set_org_ids({"outsider": ""})
    assert same_org_users(db, "") == []
