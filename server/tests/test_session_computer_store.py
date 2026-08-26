"""会话 ↔ 远程电脑关联表与状态推导。"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from blade_agent.host.sessions.runtime_index import SessionRuntime
from blade_agent.server.daemon_store import DaemonInstance, DaemonStore
from blade_agent.server.session_computer_store import (
    ONLINE_TTL_SECONDS,
    AmbiguousComputerRef,
    SessionComputerStore,
    build_views,
    computer_home,
    is_online,
    primary_daemon_id,
    resolve_computer,
    safe_label,
)

NOW = datetime(2026, 8, 26, 12, 0, 0, tzinfo=timezone.utc)


def _reset_db_cache() -> None:
    from blade_agent.server import db as db_module

    db_module.dispose_all()


def _instance(
    instance_id: str,
    label: str,
    *,
    last_seen: datetime | None = NOW,
    blade_home: str | None = "/Users/kim/.blade",
) -> DaemonInstance:
    return DaemonInstance(
        id=instance_id,
        user_id="u1",
        machine_id=f"machine-{instance_id}",
        label=label,
        hostname=label,
        os="darwin",
        arch="arm64",
        blade_home=blade_home,
        workspace="/Users/kim/work",
        allowed_paths=["~/"],
        agent_runtimes=[],
        daemon_version="1.2.3",
        created_at=NOW.isoformat(),
        last_seen_at=last_seen.isoformat() if last_seen else None,
    )


# ---- 在线判定 ----


@pytest.mark.parametrize(
    ("elapsed_seconds", "expected"),
    [
        (0, True),
        (ONLINE_TTL_SECONDS - 1, True),
        (ONLINE_TTL_SECONDS, False),
        (ONLINE_TTL_SECONDS + 1, False),
        (-5, True),  # 时钟偏差落在未来：刚写过，算在线
    ],
    ids=["now", "just-inside", "exactly-ttl", "stale", "clock-skew"],
)
def test_is_online_uses_heartbeat_freshness(elapsed_seconds: int, expected: bool) -> None:
    seen = NOW - timedelta(seconds=elapsed_seconds)
    assert is_online(seen.isoformat(), NOW) is expected


@pytest.mark.parametrize("value", [None, "", "not-a-timestamp"], ids=["none", "empty", "garbage"])
def test_is_online_rejects_unusable_timestamps(value: str | None) -> None:
    assert is_online(value, NOW) is False


def test_is_online_treats_naive_timestamp_as_utc() -> None:
    naive = (NOW - timedelta(seconds=10)).replace(tzinfo=None)
    assert is_online(naive.isoformat(), NOW) is True


# ---- 主目录反推 ----


@pytest.mark.parametrize(
    ("blade_home", "expected"),
    [
        ("/Users/kim/.blade", "/Users/kim"),
        ("/home/kim/.blade", "/home/kim"),
        (r"C:\Users\kim\.blade", r"C:\Users\kim"),
        (None, None),
        ("", None),
    ],
    ids=["macos", "linux", "windows", "none", "empty"],
)
def test_computer_home_derives_from_blade_home(blade_home: str | None, expected: str | None) -> None:
    assert computer_home(_instance("dmi_1", "mac", blade_home=blade_home)) == expected


# ---- 状态合成 ----


def test_build_views_marks_enabled_online_and_primary() -> None:
    instances = [
        _instance("dmi_1", "mac-studio"),
        _instance("dmi_2", "win-lab", last_seen=NOW - timedelta(hours=3)),
        _instance("dmi_3", "old-thinkpad"),
    ]
    views = build_views(
        instances,
        {"dmi_2": True, "dmi_3": False},
        primary_id="dmi_1",
        now=NOW,
    )
    by_id = {view.id: view for view in views}

    assert (by_id["dmi_1"].online, by_id["dmi_1"].enabled, by_id["dmi_1"].is_primary) == (
        True,
        True,
        True,
    )
    # 离线不影响"本会话可用"：两列是独立的
    assert (by_id["dmi_2"].online, by_id["dmi_2"].enabled) == (False, True)
    assert (by_id["dmi_3"].online, by_id["dmi_3"].enabled) == (True, False)


def test_build_views_keeps_primary_enabled_even_when_link_says_false() -> None:
    """主运行时那台恒可用——会话的工作目录就在它上面。"""
    views = build_views(
        [_instance("dmi_1", "mac-studio")],
        {"dmi_1": False},
        primary_id="dmi_1",
        now=NOW,
    )
    assert views[0].enabled is True


def test_build_views_without_primary_runtime() -> None:
    views = build_views([_instance("dmi_1", "mac")], {}, primary_id=None, now=NOW)
    assert views[0].is_primary is False
    assert views[0].enabled is False


@pytest.mark.parametrize(
    ("runtime_type", "daemon_id", "expected"),
    [
        ("sandbox", None, None),
        ("daemon", "dmi_1", "dmi_1"),
        ("native", "dmi_2", "dmi_2"),
        ("daemon", None, None),
    ],
    ids=["sandbox", "daemon", "native", "daemon-without-id"],
)
def test_primary_daemon_id(runtime_type: str, daemon_id: str | None, expected: str | None) -> None:
    runtime = SessionRuntime(
        session_id="s1",
        runtime_type=runtime_type,
        daemon_id=daemon_id,
        agent_runtime_id=None,
        provider_thread_id=None,
        blade_home=None,
        bound_at=NOW.isoformat(),
    )
    assert primary_daemon_id(runtime) == expected


def test_primary_daemon_id_without_binding() -> None:
    assert primary_daemon_id(None) is None


# ---- 寻址 ----


def test_resolve_computer_by_label_is_case_insensitive() -> None:
    instances = [_instance("dmi_1", "Mac-Studio")]
    assert resolve_computer(instances, "mac-studio").id == "dmi_1"
    assert resolve_computer(instances, "  Mac-Studio  ").id == "dmi_1"


def test_resolve_computer_by_id() -> None:
    instances = [_instance("dmi_1", "mac"), _instance("dmi_2", "win")]
    assert resolve_computer(instances, "dmi_2").id == "dmi_2"


def test_resolve_computer_finds_label_that_looks_like_an_id() -> None:
    """dmi_ 只是习惯前缀不是保留字：用户可以把电脑改名叫 dmi_lab。

    按前缀走 id 快路径会让这台电脑在 list 里看得见、info/start/stop 全说找不到。
    """
    instances = [_instance("dmi_abc123", "dmi_lab")]
    assert resolve_computer(instances, "dmi_lab").id == "dmi_abc123"


def test_resolve_computer_prefers_a_real_id_over_a_colliding_label() -> None:
    """一台电脑的 id 恰好是另一台的名字时，id 优先——它才是唯一标识。"""
    instances = [
        _instance("dmi_abc123", "mac"),
        _instance("dmi_zzz999", "dmi_abc123"),
    ]
    assert resolve_computer(instances, "dmi_abc123").id == "dmi_abc123"


def test_resolve_computer_rejects_duplicate_labels() -> None:
    """重名不自动选一台：静默选错机器不会报错，只会安静地在错的地方干活。"""
    instances = [_instance("dmi_1", "mac"), _instance("dmi_2", "mac")]
    with pytest.raises(AmbiguousComputerRef) as excinfo:
        resolve_computer(instances, "mac")
    assert {c.id for c in excinfo.value.candidates} == {"dmi_1", "dmi_2"}


@pytest.mark.parametrize("ref", ["", "   ", "nope", "dmi_missing"], ids=["empty", "blank", "unknown", "unknown-id"])
def test_resolve_computer_returns_none_when_no_match(ref: str) -> None:
    assert resolve_computer([_instance("dmi_1", "mac")], ref) is None


# ---- 表读写 ----


@pytest.fixture()
def store(tmp_path: Path) -> SessionComputerStore:
    _reset_db_cache()
    return SessionComputerStore(tmp_path / "sessions.db")


def test_set_enabled_is_idempotent(store: SessionComputerStore) -> None:
    store.set_enabled("s1", "dmi_1", "u1", True)
    store.set_enabled("s1", "dmi_1", "u1", True)
    assert store.links("s1") == {"dmi_1": True}
    assert store.is_enabled("s1", "dmi_1") is True


def test_stop_keeps_the_row(store: SessionComputerStore) -> None:
    """停用写 enabled=False 而不是删行，留下"这个会话用过它"的痕迹。"""
    store.set_enabled("s1", "dmi_1", "u1", True)
    store.set_enabled("s1", "dmi_1", "u1", False)
    assert store.links("s1") == {"dmi_1": False}
    assert store.is_enabled("s1", "dmi_1") is False


def test_stop_before_start_is_idempotent(store: SessionComputerStore) -> None:
    store.set_enabled("s1", "dmi_1", "u1", False)
    assert store.links("s1") == {"dmi_1": False}


def test_links_are_scoped_per_session(store: SessionComputerStore) -> None:
    store.set_enabled("s1", "dmi_1", "u1", True)
    store.set_enabled("s2", "dmi_2", "u1", True)
    assert store.links("s1") == {"dmi_1": True}
    assert store.links("s2") == {"dmi_2": True}
    assert store.is_enabled("s2", "dmi_1") is False


def test_delete_by_daemon_clears_every_session(store: SessionComputerStore) -> None:
    store.set_enabled("s1", "dmi_1", "u1", True)
    store.set_enabled("s2", "dmi_1", "u1", True)
    store.set_enabled("s1", "dmi_2", "u1", True)
    assert store.delete_by_daemon("dmi_1") == 2
    assert store.links("s1") == {"dmi_2": True}
    assert store.links("s2") == {}


def test_delete_by_session(store: SessionComputerStore) -> None:
    store.set_enabled("s1", "dmi_1", "u1", True)
    store.set_enabled("s1", "dmi_2", "u1", True)
    assert store.delete_by_session("s1") == 2
    assert store.links("s1") == {}


def test_store_survives_a_real_daemon_store_on_the_same_db(tmp_path: Path) -> None:
    """两张表同库，DaemonStore 的建表流程不能把关联表挤掉。"""
    _reset_db_cache()
    db_path = tmp_path / "sessions.db"
    daemon_store = DaemonStore(db_path)
    instance = daemon_store.upsert_instance("u1", "machine-1", hostname="mac-studio")

    computer_store = SessionComputerStore(db_path)
    computer_store.set_enabled("s1", instance.id, "u1", True)

    views = build_views(
        daemon_store.list_instances("u1"),
        computer_store.links("s1"),
        primary_id=None,
        now=NOW,
    )
    assert len(views) == 1
    assert views[0].label == "mac-studio"
    assert views[0].enabled is True
    _reset_db_cache()


def test_toggling_preserves_created_at(store: SessionComputerStore) -> None:
    """upsert 只改 enabled/updated_at，第一次启动的时间要留住。"""
    import sqlalchemy as sa

    from blade_agent.server.db_models import SessionComputerRow

    def _timestamps() -> tuple[str, str]:
        with store._session() as s:  # noqa: SLF001
            row = s.execute(
                sa.select(
                    SessionComputerRow.created_at, SessionComputerRow.updated_at
                ).where(SessionComputerRow.session_id == "s1")
            ).first()
        assert row is not None
        return str(row[0]), str(row[1])

    store.set_enabled("s1", "dmi_1", "u1", True)
    created, _ = _timestamps()

    store.set_enabled("s1", "dmi_1", "u1", False)
    created_again, updated_again = _timestamps()

    assert created_again == created
    assert updated_again >= created


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("mac\x1b[31m-studio", "mac[31m-studio"),
        ("mac\nlab", "maclab"),
        ("mac\tlab", "maclab"),
        ("老王的 Mac", "老王的 Mac"),
        ("mac-studio", "mac-studio"),
    ],
    ids=["ansi-escape", "newline", "tab", "chinese-with-space", "plain"],
)
def test_safe_label_strips_control_characters(raw: str, expected: str) -> None:
    """错误文案会被 CLI 原样打进终端，ESC 能改写整行输出。空格要留住。"""
    assert safe_label(raw) == expected


@pytest.mark.parametrize(
    ("stored", "typed"),
    [
        ("  mac-studio  ", "mac-studio"),
        ("mac-studio ", "mac-studio"),
        (" mac-studio", "  mac-studio  "),
    ],
    ids=["both-sides", "trailing", "typed-with-space"],
)
def test_resolve_computer_ignores_surrounding_whitespace(stored: str, typed: str) -> None:
    """改名接口会 strip，但 hostname 推出来的 label 不会。

    两边不一起 strip 的话，列表里显示的名字照着敲会 404——看得见却用不了。
    """
    assert resolve_computer([_instance("dmi_1", stored)], typed).id == "dmi_1"
