"""内置智能体成员的房间适配器。

最核心的一条：**它决定不理时，群里和它自己的会话历史双双无痕。** 这条守不住，
"唤醒判断交给智能体自己的运行时"就只是句口号——房间又变回了一个把消息硬塞给
智能体的调度器。

其余覆盖平台侧闸门：闸门只拦推送，不拦它主动拉取和主动发言。
"""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

from blade_agent.host.chat_rooms import Attachment, ChatRoomStore, Mention
from blade_agent.server import chat_room_agents


@pytest.fixture
def store(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> ChatRoomStore:
    made = ChatRoomStore(tmp_path / "rooms.sqlite")
    monkeypatch.setattr(
        "blade_agent.server.deps.get_chat_room_store", lambda: made, raising=False
    )
    return made


def _room_with_agent(
    store: ChatRoomStore, *, delivery_mode: str = "duty"
) -> tuple[str, str, str]:
    """返回 (room_id, 人的 member_id, 智能体的 member_id)。"""
    room = store.create_room(
        name="群", created_by="alice", created_by_display_name="张三"
    )
    human = store.find_user_member(room.id, "alice")
    assert human is not None
    agent = store.add_member(
        room_id=room.id,
        kind="agent",
        user_id="alice",
        agent_ref="abr_1",
        display_name="小财",
        added_by="alice",
        session_id="sess_agent",
        delivery_mode=delivery_mode,
    )
    return room.id, human.id, agent.id


def _say(store: ChatRoomStore, room_id: str, member_id: str, text: str, **kw):
    return store.append_message(
        room_id=room_id, author_member_id=member_id, text=text, **kw
    )


def _notify(room_id: str, message) -> None:  # noqa: ANN001
    """投递一条消息并等它派出去的任务跑完。

    适配器刻意用 ``create_task`` 让每个成员互不阻塞，所以收尾必须显式做，而且要和
    投递在同一个事件循环里——分成两次 ``asyncio.run`` 的话第二次是新循环，根本看
    不到第一次派出去的任务。
    """

    async def run() -> None:
        await chat_room_agents.notify_room_agents(room_id, message)
        pending = [
            task
            for task in asyncio.all_tasks()
            if task is not asyncio.current_task()
            and (task.get_name() or "").startswith("room-agent:")
        ]
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)

    asyncio.run(run())


@pytest.fixture
def engaged(monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, list[int]]]:
    """记录"决定出面"的调用，不真去跑智能体。"""
    calls: list[tuple[str, list[int]]] = []

    async def fake_engage(store, room_id, member, views):  # noqa: ANN001, ANN202
        calls.append((member.id, [int(v["seq"]) for v in views]))
        store.set_builtin_ingested_seq(member.id, max(int(v["seq"]) for v in views))

    monkeypatch.setattr(chat_room_agents, "_engage", fake_engage)
    return calls


def _decide(monkeypatch: pytest.MonkeyPatch, answer: bool) -> None:
    """替掉便宜判断——判定本身要打真实 LLM，不适合放进单测。"""

    async def fake(member, views):  # noqa: ANN001, ANN202
        return answer

    monkeypatch.setattr(chat_room_agents, "_should_engage", fake)


# -- 核心性质：不理就无痕 ---------------------------------------------------


def test_declining_leaves_no_trace_anywhere(
    store: ChatRoomStore,
    engaged: list[tuple[str, list[int]]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """它决定不理时：群里没有新消息，它的读取游标也不推进（=没往会话里写东西）。"""
    room_id, human_id, agent_id = _room_with_agent(store)
    _decide(monkeypatch, False)
    message = _say(store, room_id, human_id, "今天天气不错")

    _notify(room_id, message)

    assert engaged == []
    assert store.builtin_ingested_seq(agent_id) == 0
    assert [m.author_member_id for m in store.list_messages(room_id, after=0)] == [
        human_id
    ]


def test_engaging_delivers_everything_it_had_not_read(
    store: ChatRoomStore,
    engaged: list[tuple[str, list[int]]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """沉默期间的消息也要补齐——一张嘴就缺前因后果比不说话更糟。"""
    room_id, human_id, agent_id = _room_with_agent(store)
    _decide(monkeypatch, False)
    for text in ("聊点别的", "还在聊别的"):
        message = _say(store, room_id, human_id, text)
        _notify(room_id, message)

    _decide(monkeypatch, True)
    message = _say(store, room_id, human_id, "小财你看看这个")
    _notify(room_id, message)

    assert engaged == [(agent_id, [1, 2, 3])]


def test_cursor_only_advances_after_engaging(
    store: ChatRoomStore,
    engaged: list[tuple[str, list[int]]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    room_id, human_id, agent_id = _room_with_agent(store)
    _decide(monkeypatch, True)
    message = _say(store, room_id, human_id, "看看")
    _notify(room_id, message)

    assert store.builtin_ingested_seq(agent_id) == 1


# -- 平台闸门 ---------------------------------------------------------------


def test_agent_never_wakes_itself(
    store: ChatRoomStore,
    engaged: list[tuple[str, list[int]]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    room_id, _human_id, agent_id = _room_with_agent(store)
    _decide(monkeypatch, True)
    message = _say(store, room_id, agent_id, "我说的")

    _notify(room_id, message)

    assert engaged == []


def test_agent_message_only_wakes_explicitly_mentioned_agents(
    store: ChatRoomStore,
    engaged: list[tuple[str, list[int]]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """否则 N 个智能体互相唤醒会指数爆炸。"""
    room_id, _human_id, first = _room_with_agent(store)
    second = store.add_member(
        room_id=room_id,
        kind="agent",
        user_id="alice",
        agent_ref="abr_2",
        display_name="小法",
        added_by="alice",
        session_id="sess_agent_2",
    )
    _decide(monkeypatch, True)

    plain = _say(store, room_id, first, "我先说一句")
    _notify(room_id, plain)
    assert engaged == []

    mentioning = _say(
        store,
        room_id,
        first,
        "@小法 你看看",
        mentions=(Mention(kind="agent", member_id=second.id),),
    )
    _notify(room_id, mentioning)

    assert [call[0] for call in engaged] == [second.id]


def test_muted_member_is_never_pushed(
    store: ChatRoomStore,
    engaged: list[tuple[str, list[int]]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    room_id, human_id, agent_id = _room_with_agent(store, delivery_mode="muted")
    _decide(monkeypatch, True)
    message = _say(
        store,
        room_id,
        human_id,
        "@小财",
        mentions=(Mention(kind="agent", member_id=agent_id),),
    )

    _notify(room_id, message)

    assert engaged == []


def test_mention_only_member_ignores_unaddressed_talk(
    store: ChatRoomStore,
    engaged: list[tuple[str, list[int]]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    room_id, human_id, agent_id = _room_with_agent(store, delivery_mode="mention_only")
    _decide(monkeypatch, True)

    _notify(room_id, _say(store, room_id, human_id, "随便聊聊"))
    assert engaged == []

    _notify(
        room_id,
        _say(
            store,
            room_id,
            human_id,
            "@小财 这个呢",
            mentions=(Mention(kind="agent", member_id=agent_id),),
        ),
    )

    assert [call[0] for call in engaged] == [agent_id]


def test_delivery_pauses_after_too_many_agent_messages(
    store: ChatRoomStore,
    engaged: list[tuple[str, list[int]]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """几个智能体互相接话不能无限跑下去——到顶就停，直到有人说话。"""
    room_id, human_id, first = _room_with_agent(store)
    second = store.add_member(
        room_id=room_id,
        kind="agent",
        user_id="alice",
        agent_ref="abr_2",
        display_name="小法",
        added_by="alice",
        session_id="sess_agent_2",
    )
    _decide(monkeypatch, True)
    mention_second = {"mentions": (Mention(kind="agent", member_id=second.id),)}
    room = store.get_room(room_id)
    assert room is not None
    for _ in range(room.agent_turn_limit):
        _say(store, room_id, first, "@小法 接着说", **mention_second)

    # 自上一条人类消息之后已经有 MAX 条智能体消息了，这条不再投递。
    _notify(room_id, _say(store, room_id, first, "@小法 再来", **mention_second))
    assert engaged == []

    # 有人说话，计数归零，恢复投递。
    _notify(room_id, _say(store, room_id, human_id, "我来说一句"))

    assert sorted(call[0] for call in engaged) == sorted([first, second.id])


def test_member_without_a_running_ground_is_skipped(
    store: ChatRoomStore,
    engaged: list[tuple[str, list[int]]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    room = store.create_room(name="群", created_by="alice")
    human = store.find_user_member(room.id, "alice")
    assert human is not None
    store.add_member(
        room_id=room.id,
        kind="agent",
        user_id="alice",
        agent_ref="abr_1",
        display_name="小财",
        added_by="alice",
        session_id=None,
    )
    _decide(monkeypatch, True)

    _notify(room.id, _say(store, room.id, human.id, "在吗"))

    assert engaged == []


def test_removed_member_is_skipped(
    store: ChatRoomStore,
    engaged: list[tuple[str, list[int]]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    room_id, human_id, agent_id = _room_with_agent(store)
    store.remove_member(agent_id)
    _decide(monkeypatch, True)

    _notify(room_id, _say(store, room_id, human_id, "在吗"))

    assert engaged == []


# -- 唤醒判定 ---------------------------------------------------------------


def test_mentioned_member_skips_the_gate(
    store: ChatRoomStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    """被 @ 的不用判——省一次调用，也避免判定器把明确的点名判成无关。"""
    room_id, human_id, agent_id = _room_with_agent(store)
    member = store.get_member(agent_id)
    assert member is not None

    def boom() -> None:
        raise AssertionError("被 @ 时不该构造判定客户端")

    monkeypatch.setattr(chat_room_agents, "_build_wake_client", boom)
    views = [
        {
            "seq": 1,
            "text": "@小财",
            "author": {"display_name": "张三"},
            "mentions": [{"member_id": agent_id}],
        }
    ]

    assert asyncio.run(chat_room_agents._should_engage(member, views)) is True


def test_gate_failure_wakes_the_member(
    store: ChatRoomStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    """判定器是优化不是门禁：判失败就沉默会让智能体看起来坏了。"""
    room_id, _human_id, agent_id = _room_with_agent(store)
    member = store.get_member(agent_id)
    assert member is not None

    def boom() -> None:
        raise RuntimeError("fast model unavailable")

    monkeypatch.setattr(chat_room_agents, "_build_wake_client", boom)
    views = [
        {"seq": 1, "text": "随便说说", "author": {"display_name": "张三"}, "mentions": []}
    ]

    assert asyncio.run(chat_room_agents._should_engage(member, views)) is True


# -- 成本控制与游标：同一成员的多次通知必须串行、限流、且看得到触发消息 ----------


@pytest.fixture(autouse=True)
def _clear_wake_state():
    """每个用例从干净的限制窗口开始。

    ``_WAKE_RECORDS`` / ``_MEMBER_LOCKS`` 是模块级字典，测试之间会互相污染。
    """
    yield
    for key in list(chat_room_agents._WAKE_RECORDS):
        chat_room_agents._reset_wake_state(key)


def test_wake_limit_stops_a_burst_from_becoming_a_cost_bomb(
    store: ChatRoomStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    """人连发 N 条不能变成 N 次唤醒判断 + N 轮执行。

    连续发言上限拦的是"智能体自己连着说"，人类每发一条就把它重置一次，所以那个
    闸门对"人快速连发"完全不设防。这条守的是单位时间推送上限。
    """
    _decide(monkeypatch, False)
    room_id, human_id, _agent_id = _room_with_agent(store)
    limit = chat_room_agents.AGENT_WAKE_MAX_PER_WINDOW

    dispatched = 0
    real_create_task = asyncio.create_task

    def counting_create_task(coro, **kw):  # noqa: ANN001, ANN202
        nonlocal dispatched
        dispatched += 1
        return real_create_task(coro, **kw)

    monkeypatch.setattr(chat_room_agents.asyncio, "create_task", counting_create_task)

    # 同一个时间窗里连发，超过上限的那些不该再产生任务。
    for i in range(limit + 3):
        _notify(room_id, _say(store, room_id, human_id, f"第 {i} 条"))

    assert dispatched == limit


def test_wake_limit_lets_the_next_window_through(
    store: ChatRoomStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    """窗口滑过去之后要能恢复，不能把成员永久静音。"""
    _decide(monkeypatch, False)
    room_id, human_id, agent_id = _room_with_agent(store)

    for _ in range(chat_room_agents.AGENT_WAKE_MAX_PER_WINDOW + 2):
        assert chat_room_agents._wake_allowed(agent_id) in (True, False)

    # 把窗口起点挪到过去，等价于等够了时间。
    start, count = chat_room_agents._WAKE_RECORDS[agent_id]
    chat_room_agents._WAKE_RECORDS[agent_id] = (
        start - chat_room_agents.AGENT_WAKE_WINDOW_SECONDS - 1,
        count,
    )

    assert chat_room_agents._wake_allowed(agent_id) is True
    del room_id, human_id


def test_backlog_beyond_one_page_still_sees_the_triggering_message(
    store: ChatRoomStore,
) -> None:
    """积压超过一页时，必须看到**触发它的那条**，不是最老的一页。

    回归：按 seq 升序 limit 取一页拿到的是最早的消息；``mention_only`` 的成员在
    第 MAX_CATCH_UP_MESSAGES+1 条被 @ 时永远看不到那个 @，于是永远不说话。
    """
    room_id, human_id, agent_id = _room_with_agent(store, delivery_mode="mention_only")

    for i in range(chat_room_agents.MAX_CATCH_UP_MESSAGES + 5):
        _say(store, room_id, human_id, f"闲聊 {i}")
    trigger = _say(
        store,
        room_id,
        human_id,
        "小财你来看下",
        mentions=[Mention(kind="agent", member_id=agent_id)],
    )

    # 游标停在 0（沉默很久之后突然被叫醒）。
    pending = chat_room_agents._pending_since(store, room_id, 0)

    assert pending, "必须取到消息"
    assert pending[-1].id == trigger.id, "触发消息必须在窗口里，且位于末尾"


def test_backlog_never_skips_the_prefix(store: ChatRoomStore) -> None:
    """窗口必须从游标之后第一条**连续**开始，不能只截最新一页。

    回归：只取「最新一页」时，窗口从中间开始，而 ``_engage`` 按 ``max(seq)`` 推进
    游标——被落在窗口外的那段前缀游标一旦越过就再也读不到了，不是"留到下一轮"。
    """
    room_id, human_id, _agent_id = _room_with_agent(store)
    total = chat_room_agents.MAX_CATCH_UP_MESSAGES + 5
    for i in range(total):
        _say(store, room_id, human_id, f"第 {i} 条")

    pending = chat_room_agents._pending_since(store, room_id, 0)

    # 一页装不下就接着取，直到把游标之后的都覆盖上。
    assert [int(m.seq) for m in pending] == list(range(1, total + 1))


def test_backlog_over_the_page_cap_resumes_without_gaps(
    store: ChatRoomStore,
) -> None:
    """超过总上限时靠前的那段优先，游标连续推进，剩下的下一轮接着读——没有缺口。"""
    room_id, human_id, _agent_id = _room_with_agent(store)
    cap = chat_room_agents.MAX_CATCH_UP_MESSAGES * chat_room_agents.MAX_CATCH_UP_PAGES
    total = cap + 7
    for i in range(total):
        _say(store, room_id, human_id, f"第 {i} 条")

    first = chat_room_agents._pending_since(store, room_id, 0)
    assert [int(m.seq) for m in first] == list(range(1, cap + 1))

    # 模拟 _engage：游标推进到这一批的末尾，下一轮从那里继续，正好接上。
    cursor = int(first[-1].seq)
    second = chat_room_agents._pending_since(store, room_id, cursor)
    assert [int(m.seq) for m in second] == list(range(cap + 1, total + 1))


def test_backlog_within_one_page_is_returned_whole(store: ChatRoomStore) -> None:
    """积压没超过一页时照旧全部返回，不做无谓的截断。"""
    room_id, human_id, _agent_id = _room_with_agent(store)
    for i in range(3):
        _say(store, room_id, human_id, f"第 {i} 条")

    pending = chat_room_agents._pending_since(store, room_id, 0)

    assert [m.text for m in pending] == ["第 0 条", "第 1 条", "第 2 条"]


def test_nothing_pending_when_the_cursor_is_caught_up(store: ChatRoomStore) -> None:
    room_id, human_id, _agent_id = _room_with_agent(store)
    _say(store, room_id, human_id, "就一条")

    assert chat_room_agents._pending_since(store, room_id, store.latest_seq(room_id)) == []


def test_concurrent_notifications_do_not_double_deliver(
    store: ChatRoomStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    """同一成员的两个并发通知不能把同一批消息投递两次。

    唤醒判断会让出事件循环，两个任务会在判断期间读到同一个游标——不串行的话
    两份重叠的消息都写进会话，智能体会以为同一件事被说了两遍。
    """
    room_id, human_id, agent_id = _room_with_agent(store)
    _say(store, room_id, human_id, "开工了")

    delivered: list[int] = []

    async def slow_decide(member, views):  # noqa: ANN001, ANN202
        # 故意让出事件循环：这是竞态的窗口。
        await asyncio.sleep(0)
        return True

    async def fake_engage(store, room_id, member, views):  # noqa: ANN001, ANN202
        highest = max(int(v["seq"]) for v in views)
        delivered.append(highest)
        store.set_builtin_ingested_seq(member.id, highest)

    monkeypatch.setattr(chat_room_agents, "_should_engage", slow_decide)
    monkeypatch.setattr(chat_room_agents, "_engage", fake_engage)

    async def run() -> None:
        await asyncio.gather(
            chat_room_agents._handle_notification(room_id, agent_id),
            chat_room_agents._handle_notification(room_id, agent_id),
        )

    asyncio.run(run())

    # 第一次推进游标之后，第二次不该再看到任何没读过的消息。
    assert len(delivered) == 1, f"同一批消息被投递了 {len(delivered)} 次：{delivered}"


def test_different_members_do_not_block_each_other(
    store: ChatRoomStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    """锁的粒度是成员：一个智能体慢不该让另一个也干等。"""
    room_id, human_id, first = _room_with_agent(store)
    second = store.add_member(
        room_id=room_id,
        kind="agent",
        user_id="alice",
        agent_ref="abr_2",
        display_name="小法",
        added_by="alice",
        session_id="sess_agent_2",
    )
    _say(store, room_id, human_id, "两个都看看")

    order: list[str] = []

    async def slow_decide(member, views):  # noqa: ANN001, ANN202
        await asyncio.sleep(0)
        return True

    async def fake_engage(store, room_id, member, views):  # noqa: ANN001, ANN202
        order.append(member.id)
        store.set_builtin_ingested_seq(member.id, max(int(v["seq"]) for v in views))

    monkeypatch.setattr(chat_room_agents, "_should_engage", slow_decide)
    monkeypatch.setattr(chat_room_agents, "_engage", fake_engage)

    async def run() -> None:
        await asyncio.gather(
            chat_room_agents._handle_notification(room_id, first),
            chat_room_agents._handle_notification(room_id, second.id),
        )

    asyncio.run(run())

    assert sorted(order) == sorted([first, second.id])


def test_uploaded_file_is_visible_to_the_agent(store: ChatRoomStore) -> None:
    """上传文件那条消息 text 是空的，附件名必须进到模型能看到的内容里。

    回归：只渲染 ``名字：正文`` 时会得到一行「张三：」——唤醒判断看到一条像空消息的
    东西很容易回 NO；就算出面了，它也不知道该 `blade room files get` 哪个文件。
    """
    room_id, human_id, _agent_id = _room_with_agent(store)
    message = store.append_message(
        room_id=room_id,
        author_member_id=human_id,
        text="",
        attachments=(Attachment(name="季度报表.xlsx", size=2048),),
    )

    views = chat_room_agents._views(store, room_id, [message])
    rendered = chat_room_agents._render_recent(views)

    assert "季度报表.xlsx" in rendered


def test_plain_text_message_is_rendered_unchanged(store: ChatRoomStore) -> None:
    """没有附件时不要凭空多出方括号，保持原来的形状。"""
    room_id, human_id, _agent_id = _room_with_agent(store)
    message = store.append_message(
        room_id=room_id, author_member_id=human_id, text="大家好"
    )

    views = chat_room_agents._views(store, room_id, [message])

    assert chat_room_agents._render_recent(views) == "张三：大家好"
