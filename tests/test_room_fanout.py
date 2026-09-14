"""多 worker 下的房间事件扇出。

见 docs/specs/260913-cross-worker-room-fanout/design.md。

这里覆盖三类东西，都是「不写测试就只会在多 worker 部署上静默出错」的：

- **开关与退化**（I2）：单 worker 部署必须一个字节都不变——不写登记表、
  不发 HTTP。
- **扇出语义**（I1/I3）：远端失败不影响本地广播、不影响调用方；不重试。
- **生命周期**：引用计数（同一用户多标签页）、断开注销、过期登记不投递。

端到端「两个用户分属不同 worker」必须真实多 worker 才能验，单进程测试里
两个 worker 其实是同一个进程，emit 天然可见，会假绿——那条在容器里手工跑。
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
import sqlalchemy as sa

from blade_agent.server import room_fanout
from blade_agent.server.chat_room_socket import LocalRoomSubscriptions
from blade_agent.server.room_fanout import RoomFanout, fanout_enabled
from blade_agent.server.room_subscriptions import RoomSubscriptionRegistry


@pytest.fixture
def registry(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> RoomSubscriptionRegistry:
    made = RoomSubscriptionRegistry(tmp_path / "rooms.db")
    monkeypatch.setattr(
        "blade_agent.server.deps.get_room_subscription_registry", lambda: made
    )
    return made


def _age_heartbeat(registry: RoomSubscriptionRegistry, *, hours: int) -> None:
    """把登记行的最后心跳推到过去，模拟一个已经崩掉、不会自己清理的 worker。"""
    from blade_agent.host.db_models import RoomSubscription

    stale = (datetime.now(timezone.utc) - timedelta(hours=hours)).isoformat()
    with registry._sessionmaker() as session:  # noqa: SLF001 - 故意绕过公开 API
        session.execute(sa.update(RoomSubscription).values(heartbeat_at=stale))
        session.commit()


@pytest.fixture(autouse=True)
def _reset_local() -> None:
    """本进程的订阅记录是模块级单例，用例之间必须隔离。"""
    import blade_agent.server.chat_room_socket as socket_module

    socket_module._local_subscriptions = LocalRoomSubscriptions()
    yield
    socket_module._local_subscriptions = LocalRoomSubscriptions()


# -- 开关与退化（I2） -------------------------------------------------------


def test_fanout_is_off_for_a_single_worker(monkeypatch: pytest.MonkeyPatch) -> None:
    """单 worker 部署没有可投递的远端，整个扇出面不启用。"""
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "http://127.0.0.1:18020")
    monkeypatch.delenv("BLADE_AGENT_PYTHON_WORKERS", raising=False)

    assert fanout_enabled() is False


def test_fanout_is_on_only_with_several_workers(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "http://127.0.0.1:18020")
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "4")

    assert fanout_enabled() is True


def test_fanout_is_off_without_a_service_url(monkeypatch: pytest.MonkeyPatch) -> None:
    """没有实例身份就无从寻址，即使 worker 数 > 1 也不启用。"""
    monkeypatch.delenv("BLADE_AGENT_SERVICE_URL", raising=False)
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "4")

    assert fanout_enabled() is False


def test_publish_is_a_noop_when_disabled(
    monkeypatch: pytest.MonkeyPatch, registry: RoomSubscriptionRegistry
) -> None:
    """单 worker 下 publish 不发任何请求，也不碰登记表。"""
    monkeypatch.delenv("BLADE_AGENT_SERVICE_URL", raising=False)
    monkeypatch.delenv("BLADE_AGENT_PYTHON_WORKERS", raising=False)

    asyncio.run(RoomFanout().publish("room_1", "room:message", {"x": 1}))

    assert registry.list_active("room_1") == []


# -- 扇出语义（I1/I3） ------------------------------------------------------


def test_publish_reaches_other_workers_only(
    monkeypatch: pytest.MonkeyPatch, registry: RoomSubscriptionRegistry
) -> None:
    """只投给别的 worker，不投给自己（自己已经 emit 过了）。"""
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "http://127.0.0.1:18020")
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "3")
    registry.register(room_id="room_1", user_id="u1", service_url="http://127.0.0.1:18020")
    registry.register(room_id="room_1", user_id="u2", service_url="http://127.0.0.1:18022")

    posted: list[tuple[str, dict]] = []

    class FakeClient:
        def __init__(self, **kwargs):  # noqa: ANN003, ANN204
            pass

        async def __aenter__(self):  # noqa: ANN204
            return self

        async def __aexit__(self, *args):  # noqa: ANN002, ANN204
            return False

        async def post(self, url, json=None):  # noqa: ANN001, ANN202
            posted.append((url, json))
            return type("R", (), {"status_code": 200})()

    monkeypatch.setattr(room_fanout.httpx, "AsyncClient", FakeClient)

    asyncio.run(RoomFanout().publish("room_1", "room:message", {"seq": 1}))

    assert [url for url, _ in posted] == ["http://127.0.0.1:18022/internal/rooms/fanout"]
    assert posted[0][1]["event"] == "room:message"


def test_publish_never_raises_when_a_target_is_dead(
    monkeypatch: pytest.MonkeyPatch, registry: RoomSubscriptionRegistry
) -> None:
    """远端不可达只记日志：调用方是消息写入路径，不能因为扇出失败而报错（I3）。"""
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "http://127.0.0.1:18020")
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "2")
    registry.register(room_id="room_1", user_id="u2", service_url="http://127.0.0.1:18022")

    class DeadClient:
        def __init__(self, **kwargs):  # noqa: ANN003, ANN204
            pass

        async def __aenter__(self):  # noqa: ANN204
            return self

        async def __aexit__(self, *args):  # noqa: ANN002, ANN204
            return False

        async def post(self, url, json=None):  # noqa: ANN001, ANN202
            raise room_fanout.httpx.ConnectError("connection refused")

    monkeypatch.setattr(room_fanout.httpx, "AsyncClient", DeadClient)

    # 不抛异常即通过。
    asyncio.run(RoomFanout().publish("room_1", "room:message", {"seq": 1}))


def test_publish_does_not_retry_a_failing_target(
    monkeypatch: pytest.MonkeyPatch, registry: RoomSubscriptionRegistry
) -> None:
    """失败不重试：送达是尽力而为 + 可补拉，重试只会在故障时放大负载（I1）。"""
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "http://127.0.0.1:18020")
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "2")
    registry.register(room_id="room_1", user_id="u2", service_url="http://127.0.0.1:18022")

    attempts = 0

    class FlakyClient:
        def __init__(self, **kwargs):  # noqa: ANN003, ANN204
            pass

        async def __aenter__(self):  # noqa: ANN204
            return self

        async def __aexit__(self, *args):  # noqa: ANN002, ANN204
            return False

        async def post(self, url, json=None):  # noqa: ANN001, ANN202
            nonlocal attempts
            attempts += 1
            return type("R", (), {"status_code": 503})()

    monkeypatch.setattr(room_fanout.httpx, "AsyncClient", FlakyClient)

    asyncio.run(RoomFanout().publish("room_1", "room:message", {"seq": 1}))

    assert attempts == 1


def test_publish_refuses_an_unlisted_event(
    monkeypatch: pytest.MonkeyPatch, registry: RoomSubscriptionRegistry
) -> None:
    """不在白名单里的事件不投递（I6 的发送侧）。"""
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "http://127.0.0.1:18020")
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "2")
    registry.register(room_id="room_1", user_id="u2", service_url="http://127.0.0.1:18022")

    posted: list[tuple[str, dict]] = []

    class FakeClient:
        def __init__(self, **kwargs):  # noqa: ANN003, ANN204
            pass

        async def __aenter__(self):  # noqa: ANN204
            return self

        async def __aexit__(self, *args):  # noqa: ANN002, ANN204
            return False

        async def post(self, url, json=None):  # noqa: ANN001, ANN202
            posted.append((url, json))
            return type("R", (), {"status_code": 200})()

    monkeypatch.setattr(room_fanout.httpx, "AsyncClient", FakeClient)

    asyncio.run(RoomFanout().publish("room_1", "session:updated", {"x": 1}))

    assert posted == []


# -- 登记表：过期与清理（I4） -----------------------------------------------


def test_expired_rows_are_not_delivered_to(
    registry: RoomSubscriptionRegistry,
) -> None:
    """worker 崩了不会自己清理；过期行不能再当投递目标。"""
    registry.register(room_id="room_1", user_id="u1", service_url="http://w1")
    _age_heartbeat(registry, hours=1)

    assert registry.list_active("room_1") == []


def test_purge_expired_removes_stale_rows(
    registry: RoomSubscriptionRegistry,
) -> None:
    registry.register(room_id="room_1", user_id="u1", service_url="http://w1")
    _age_heartbeat(registry, hours=1)

    assert registry.purge_expired() == 1
    assert registry.list_active("room_1") == []


def test_heartbeat_does_not_resurrect_a_deleted_row(
    registry: RoomSubscriptionRegistry,
) -> None:
    """续期不能把已注销的行复活——注销是权威的。"""
    registry.register(room_id="room_1", user_id="u1", service_url="http://w1")
    registry.unregister(room_id="room_1", user_id="u1", service_url="http://w1")

    registry.heartbeat(room_id="room_1", user_id="u1", service_url="http://w1")

    assert registry.list_active("room_1") == []


def test_register_is_idempotent(registry: RoomSubscriptionRegistry) -> None:
    """重复订阅同一房间只该有一行。"""
    for _ in range(3):
        registry.register(room_id="room_1", user_id="u1", service_url="http://w1")

    assert len(registry.list_active("room_1")) == 1


# -- 本进程引用计数 ---------------------------------------------------------


def test_second_tab_on_the_same_worker_keeps_the_registration() -> None:
    """同一用户在同一 worker 上开两个标签页，关一个不能让另一个静默失联。

    回归：直接按 sid 注销时，关掉一个标签页就删了登记行，另一个还开着的标签页
    收不到广播，而且不会自己恢复（它不会重新订阅）。
    """
    subs = LocalRoomSubscriptions()

    assert subs.track(sid="s1", room_id="r1", user_id="u1") is True  # 第一个：该登记
    assert subs.track(sid="s2", room_id="r1", user_id="u1") is False  # 第二个：已有

    # 关掉第一个：不能注销，登记行还得留着。
    assert subs.release(sid="s1", room_id="r1", user_id="u1") is False

    # 现在 s2 是最后一个持有者了，它断开时应该注销。
    assert subs.rooms_for_sid("s2", "u1") == ["r1"]
    assert subs.release(sid="s2", room_id="r1", user_id="u1") is True


def test_last_tab_close_deregisters() -> None:
    subs = LocalRoomSubscriptions()
    subs.track(sid="s1", room_id="r1", user_id="u1")

    assert subs.release_sid(sid="s1", user_id="u1") == ["r1"]


def test_disconnect_releases_only_rooms_without_other_holders() -> None:
    """一个 sid 订阅多个房间时，断开要逐个判断是否还有别的持有者。"""
    subs = LocalRoomSubscriptions()
    subs.track(sid="s1", room_id="shared", user_id="u1")
    subs.track(sid="s2", room_id="shared", user_id="u1")  # 另一个标签页还在
    subs.track(sid="s1", room_id="solo", user_id="u1")  # 只有它自己

    released = subs.release_sid(sid="s1", user_id="u1")

    assert released == ["solo"]
    assert subs.tracked_keys() == (("shared", "u1"),)


def test_repeat_subscribe_from_the_same_sid_is_idempotent() -> None:
    """同一个 sid 重复订阅同一房间不该把引用计数加两次。"""
    subs = LocalRoomSubscriptions()

    assert subs.track(sid="s1", room_id="r1", user_id="u1") is True
    assert subs.track(sid="s1", room_id="r1", user_id="u1") is False

    assert subs.release(sid="s1", room_id="r1", user_id="u1") is True
