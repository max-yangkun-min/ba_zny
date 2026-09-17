"""内置 blade-agent 成员的房间适配器。

见 docs/specs/260901-chat-rooms/design.md §3 §5 §6。

**这个文件是一个智能体运行时的实现，不是房间的一部分。** 房间对智能体的契约只有
三个动作，其中只有一个是它"受"的：

    平台 → 智能体   notify(room_id, latest_seq)   尽力而为
    智能体 → 平台   GET  messages?after=          想拉就拉
    智能体 → 平台   POST say                      想说才调

一期 `notify` 的传输就是本模块的一次进程内函数调用——内置智能体本来就跑在同一个
服务里。但形状按契约写：收通知 → 自己拉 → 自己判断 → 自己 say。三期换成反向连接
时只换传输，这里的逻辑不动。

反过来做（图省事让房间直接把消息塞进智能体的 session）会把契约做没：等接外部
智能体时才发现房间和内置适配器已经长在一起了。
"""

from __future__ import annotations

import asyncio
import logging
from typing import Any

from blade_agent.host._engine_helpers import extract_message_text
from blade_agent.host.chat_rooms import (
    DEFAULT_AGENT_TURN_LIMIT,
    ChatRoomMember,
    ChatRoomMessage,
)

log = logging.getLogger(__name__)

# 一次唤醒判断能看到的最近协同消息条数。给足上下文判断"这事跟我有没有关系"，
# 又不至于让这次判断本身变贵——它的存在意义就是比开一整轮便宜。
WAKE_CONTEXT_MESSAGES = 20

# 一次补给智能体的协同消息条数上限。沉默很久之后突然被叫醒时，不把整个协同空间的历史
# 一次性灌进它的上下文。
MAX_CATCH_UP_MESSAGES = 60

# 补积压时最多连续取几页。一页装不下就接着取，保证窗口从左端（游标之后第一条）
# 开始连续覆盖——``_engage`` 会按 max(seq) 推进游标，跳过中间任何一段都是永久的。
# 这个上限只用来防止极端积压把一轮上下文撑爆，超出部分留到下一个窗口。
MAX_CATCH_UP_PAGES = 5

# 单位时间推送上限：每个成员在一个时间窗内最多被叫醒几次。
#
# 连续发言上限（``room.agent_turn_limit``）拦的是「智能体自己连着说」，而人类每
# 发一条就把它重置一次——所以光有它拦不住「人连着发 N 条 → 触发 N 次唤醒判断 +
# N 轮完整执行」。这条是那个缺口的兵底：唤醒判断和整轮执行都要花 LLM 的钱，不能
# 让消息频率直接决定成本。
AGENT_WAKE_WINDOW_SECONDS = 60.0
AGENT_WAKE_MAX_PER_WINDOW = 3

# 每个成员同一时刻只有一个通知在处理。
#
# 为什么必须串行：``_handle_notification`` 要「先拉消息 → 跑唤醒判断（一次 LLM
# 调用，会让出事件循环）→ 推进游标」。两个并发任务会在判断期间读到同一个
# ``last_ingested_seq``，于是两份重叠的消息都被写进会话历史，智能体会以为同一件
# 事被说了两遍。锁的粒度就是成员：不同成员互不影响。
_MEMBER_LOCKS: dict[str, asyncio.Lock] = {}
_MEMBER_LOCKS_GUARD = asyncio.Lock()

# member_id -> 这个时间窗内已经被叫醒的次数、以及窗口起点（单调时钟）。
_WAKE_RECORDS: dict[str, tuple[float, int]] = {}


async def _member_lock(member_id: str) -> asyncio.Lock:
    async with _MEMBER_LOCKS_GUARD:
        lock = _MEMBER_LOCKS.get(member_id)
        if lock is None:
            lock = asyncio.Lock()
            _MEMBER_LOCKS[member_id] = lock
        return lock


def _wake_allowed(member_id: str, now: float | None = None) -> bool:
    """这个成员在当前时间窗里还能不能再被叫醒。

    不做重试也不做排队：超限就直接放过这一条。被拦掉的消息不会丢——游标没推进，
    下一个窗口里任何一次唤醒都会把它补上。
    """
    import time as _time

    now = _time.monotonic() if now is None else now
    window_start, count = _WAKE_RECORDS.get(member_id, (now, 0))
    if now - window_start >= AGENT_WAKE_WINDOW_SECONDS:
        _WAKE_RECORDS[member_id] = (now, 1)
        return True
    if count >= AGENT_WAKE_MAX_PER_WINDOW:
        return False
    _WAKE_RECORDS[member_id] = (window_start, count + 1)
    return True


def _reset_wake_state(member_id: str) -> None:
    """测试用：清掉一个成员的限制窗口与锁。"""
    _WAKE_RECORDS.pop(member_id, None)
    _MEMBER_LOCKS.pop(member_id, None)

_WAKE_SYSTEM_PROMPT = """你在判断一条协同消息是否需要某个成员出面。

只回答一个词：YES 或 NO。不要解释。

判定标准：这条消息是不是在找他、或者明显落在他的职责范围内、或者他掌握的信息
能直接推进当前这件事。仅仅是话题沾边、或者别人已经在处理了，回 NO。

拿不准时回 YES——他看到完整上下文后仍可以选择不说话。"""


def _member_persona(member: ChatRoomMember) -> str:
    lines = [f"成员名字：{member.display_name}"]
    if member.wake_prompt.strip():
        # 这个成员自己配置的判定规则。平台不解释它的内容，原样交给模型。
        lines.append(f"他自己写的出面规则：\n{member.wake_prompt.strip()}")
    return "\n".join(lines)


def _render_recent(messages: list[dict[str, Any]]) -> str:
    """把房间消息摊平成给模型读的文本。

    附件必须写出来。上传文件产生的那条消息 ``text`` 是空的（文件本身就是内容），
    只渲染名字加冒号会得到一行「张三：」——唤醒判断看到一条像空消息的东西很容易回
    NO；就算出面了，它也不知道该去取哪个文件。
    """
    lines: list[str] = []
    for m in messages:
        parts = [f"{m['author']['display_name']}：{m['text']}"]
        attachments = m.get("attachments") or []
        if attachments:
            names = "、".join(str(a.get("name", "")) for a in attachments)
            parts.append(f"［附件：{names}］")
        lines.append("".join(parts))
    return "\n".join(lines)


def _gate_allows(
    *,
    member: ChatRoomMember,
    message: ChatRoomMessage,
    author_is_agent: bool,
    agent_messages_since_human: int,
    agent_turn_limit: int,
) -> bool:
    """平台侧的确定性闸门。**只拦推送，不拦它主动拉取和主动发言。**

    唤醒判断交给智能体之后，平台不知道一条消息会引发多少次 LLM 调用，所以这几条
    留在平台，用规则而不是提示词——它们属于失控/不可逆成本那一类。
    """
    if member.session_id is None:
        return False
    # 自己说的话不会把自己叫醒。
    if message.author_member_id == member.id:
        return False
    mentioned = any(m.member_id == member.id for m in message.mentions)
    if member.delivery_mode == "muted":
        return False
    if member.delivery_mode == "mention_only" and not mentioned:
        return False
    # 智能体说的话只唤醒被它显式 @ 的智能体，否则 N 个智能体互相唤醒会指数爆炸。
    if author_is_agent and not mentioned:
        return False
    if agent_messages_since_human >= agent_turn_limit:
        log.info(
            "room agent delivery paused: room=%s member=%s agent_messages=%s limit=%s",
            message.room_id,
            member.id,
            agent_messages_since_human,
            agent_turn_limit,
        )
        return False
    return True


async def notify_room_agents(room_id: str, message: ChatRoomMessage) -> None:
    """戳一下房间里该被戳的智能体成员。

    每个成员一个独立任务，互不阻塞、互不影响：一个智能体判断失败不该让另一个也
    收不到。整个过程不阻塞消息写入与对其他成员的广播。
    """
    from blade_agent.server.deps import get_chat_room_store

    store = get_chat_room_store()
    members = store.list_members(room_id)
    by_id = {m.id: m for m in members}
    author = by_id.get(message.author_member_id)
    author_is_agent = author is not None and author.is_agent
    since_human = store.count_agent_messages_since_human(room_id)
    room = store.get_room(room_id)
    limit = room.agent_turn_limit if room is not None else DEFAULT_AGENT_TURN_LIMIT

    for member in members:
        if not member.is_agent:
            continue
        if not _gate_allows(
            member=member,
            message=message,
            author_is_agent=author_is_agent,
            agent_messages_since_human=since_human,
            agent_turn_limit=limit,
        ):
            continue
        # 单位时间推送上限。放在建任务之前，被拦掉的连唤醒判断都不会发生。
        if not _wake_allowed(member.id):
            log.info(
                "room agent wake throttled: room=%s member=%s window=%.0fs max=%s",
                room_id,
                member.id,
                AGENT_WAKE_WINDOW_SECONDS,
                AGENT_WAKE_MAX_PER_WINDOW,
            )
            continue
        asyncio.create_task(
            _handle_notification(room_id, member.id),
            name=f"room-agent:{room_id}:{member.id}",
        )


async def _handle_notification(room_id: str, member_id: str) -> None:
    """一个智能体成员收到通知之后自己做的事。

    1. **先不碰它的 session history。**
    2. 拉协同消息，跑一次便宜判断：要不要理。
    3. 要理 → 把它还没读进去的那些协同消息写进 session 并发起执行。
    4. 不理 → 什么都不做。协同空间里无痕，它自己历史里也无痕。

    **同一成员的多次通知在这里串行。** 唤醒判断会让出事件循环，两个并发任务会在
    判断期间读到同一个游标，把重叠的消息重复写进会话——智能体会以为同一件事被说了
    两遍。拿锁之后再读游标，就把这个窗口关掉了。
    """
    from blade_agent.server.deps import get_chat_room_store

    lock = await _member_lock(member_id)
    async with lock:
        try:
            store = get_chat_room_store()
            member = store.get_member(member_id)
            if member is None or not member.is_active or member.session_id is None:
                return

            # 自己拉。从上次真正读进去的位置往后——沉默期间的消息也要补齐，否则它
            # 一张嘴就缺前因后果。
            ingested = store.builtin_ingested_seq(member_id)
            pending = _pending_since(store, room_id, ingested)
            if not pending:
                return
            views = _views(store, room_id, pending)

            if not await _should_engage(member, views):
                return

            await _engage(store, room_id, member, views)
        except asyncio.CancelledError:
            raise
        except Exception:
            log.warning(
                "room agent notification failed: room=%s member=%s",
                room_id,
                member_id,
                exc_info=True,
            )


def _pending_since(
    store: Any, room_id: str, ingested: int
) -> list[ChatRoomMessage]:
    """取出该成员还没读过的消息，**保证触发它的那条在窗口里**。

    ``after`` 是升序语义，直接取一页拿到的是最老的那些。积压超过一页时，
    ``mention_only`` 的成员在第 61 条被 @ 却只能评估 1-60，永远看不到那个 @，
    于是永远沉默。

    窗口右端因此对齐到最新一条。但**左端必须正好接在游标后面**：``_engage`` 用
    这一批的 ``max(seq)`` 推进游标，如果窗口从中间某条开始，中间那段就再也没机会
    被读到（游标一旦越过就是永久的）。所以一页装不下时，从游标开始连续取多页，
    最多 ``MAX_CATCH_UP_PAGES`` 页——宁可这一轮上下文长一点，也不能漏消息。

    真的超过总上限时，仍然从游标开始取（靠前的那段优先），让游标连续推进，剩下的
    留到下一个窗口。这样任何一条消息要么这一轮读到，要么下一轮读到，不会被跳过。
    """
    latest = store.latest_seq(room_id)
    if latest <= ingested:
        return []
    window: list[ChatRoomMessage] = []
    cursor = ingested
    for _ in range(MAX_CATCH_UP_PAGES):
        page = store.list_messages(room_id, after=cursor, limit=MAX_CATCH_UP_MESSAGES)
        if not page:
            break
        window.extend(page)
        cursor = int(page[-1].seq)
        if cursor >= latest:
            break
    return window


def _views(store: Any, room_id: str, messages: list[ChatRoomMessage]) -> list[dict[str, Any]]:
    from blade_agent.host.chat_rooms.views import build_room_message_views

    return build_room_message_views(
        messages, members=store.list_members(room_id, include_removed=True)
    )


async def _should_engage(
    member: ChatRoomMember, views: list[dict[str, Any]]
) -> bool:
    """便宜快速的一次判断：这轮该不该出面。

    这**不是**"该不该说话"——那个决定在它看到完整上下文之后由它自己做。这里只是
    注意力过滤，替它挡掉明显无关的，省下开一整轮的钱。

    判断失败时返回 True（叫醒）。理由：判定器是优化，不是门禁；判失败就沉默会让
    智能体看起来坏了，而失控成本已经由平台闸门兜住了。
    """
    # 被 @ 的不用判，直接出面。
    last = views[-1]
    if any(m["member_id"] == member.id for m in last.get("mentions", [])):
        return True

    try:
        client = await asyncio.to_thread(_build_wake_client)
    except Exception:
        log.warning(
            "room wake gate unavailable, waking member %s", member.id, exc_info=True
        )
        return True

    recent = views[-WAKE_CONTEXT_MESSAGES:]
    prompt = (
        f"{_member_persona(member)}\n\n"
        f"协同空间里最近的对话：\n{_render_recent(recent)}\n\n"
        f"最新一条是否需要「{member.display_name}」出面？只回 YES 或 NO。"
    )
    try:
        response = await client.complete(
            [
                {"role": "system", "content": _WAKE_SYSTEM_PROMPT},
                {"role": "user", "content": prompt},
            ]
        )
    except Exception:
        log.warning("room wake gate failed, waking member %s", member.id, exc_info=True)
        return True
    text = extract_message_text(response.get("content") or "").strip().upper()
    return not text.startswith("NO")


def _build_wake_client() -> Any:
    """判定用的廉价客户端。

    ``fast_profile()`` 在没配 ``FAST_MODEL`` 时自动回落主模型——这时判定不再便宜，
    但仍然比开一整轮便宜（一次极短的问答 vs 一整轮带工具的执行）。
    """
    from blade_agent.host.llm.client import OpenAICompatLLMClient
    from blade_agent.server.deps import get_engine

    config = get_engine()._config
    return OpenAICompatLLMClient(config.fast_profile(probe_service=False))


async def _engage(
    store: Any,
    room_id: str,
    member: ChatRoomMember,
    views: list[dict[str, Any]],
) -> None:
    """决定出面：把这批协同消息写进它的会话并发起执行。

    投递模式沿用 ``routes/_agent_board_notify.py`` 那条已经踩过坑的路径：会话忙则
    入队、闲则直接跑并接管 follow-up / memory 收尾（直调 ``engine.chat`` 不经过
    Socket.IO handler 的 finally，漏掉收尾会让 follow-up 永远停在 pending）。
    """
    from blade_agent.server.bridge import create_socket_bridge
    from blade_agent.server.deps import (
        append_pending_user_message,
        get_engine,
        get_socketio_server,
    )

    session_id = member.session_id
    assert session_id is not None
    engine = get_engine()
    members = store.list_members(room_id)
    # 房间现场（房间标识、名单、说话方式）走 chat-room 这条 Context contribution，
    # 不拼进用户输入——平台指令不属于用户说的话，也不该被持久化成历史。
    # 这一轮的内容就是「谁说了什么」，由 _room_message 给出，作者边界保留。
    note = _room_note(room_id, member, members)
    text = _room_message(member, views)
    highest = max(int(v["seq"]) for v in views)

    # 先推进游标再投递：投递失败重来一次会重复写进会话，而重复的协同消息在它的
    # 上下文里比少一条更糟——它会以为同一件事被说了两遍。
    store.set_builtin_ingested_seq(member.id, highest)

    if engine._has_running_chat(session_id):
        append_pending_user_message(session_id, text)
        return

    sio = get_socketio_server()
    bridge = create_socket_bridge(sio, engine, session_id)
    # 开工/收工各广播一次成员变化：界面上那盏"正在工作"的灯靠它亮灭。
    # 放在 try 外面和 finally 里，保证跑挂了灯也会灭。
    await _announce_members(room_id)
    try:
        await engine.chat(
            session_id, text, event_handler=bridge, room_note=note, start_reason="background"
        )
    except RuntimeError as exc:
        if "already running" in str(exc):
            append_pending_user_message(session_id, text)
            return
        raise
    finally:
        await _finalize(engine, session_id)
        await _announce_members(room_id)


async def _announce_members(room_id: str) -> None:
    from blade_agent.server.chat_room_socket import broadcast_room_members_changed

    try:
        await broadcast_room_members_changed(room_id)
    except Exception:
        log.warning("announce room members failed: room=%s", room_id, exc_info=True)


async def _finalize(engine: Any, session_id: str) -> None:
    try:
        pending_title = engine.take_pending_session_title(session_id)
        pending_memory = engine.take_pending_memory_extraction(session_id)
        await engine.finalize_pending_session_title(session_id, pending_title)
        await engine.finalize_pending_memory_extraction(session_id, pending_memory)
    except Exception:
        log.warning("room agent finalize failed: session=%s", session_id, exc_info=True)


def _room_note(
    room_id: str,
    member: ChatRoomMember,
    members: list[ChatRoomMember],
) -> str:
    """房间现场：它是谁、房间在哪、还有谁、以及怎么在空间里说话。

    这些是平台给的运行时信息，走 ``chat-room`` 这条 Context contribution，不拼进
    用户输入。表单是 diff：名单没变的时候不产生新的注入。
    """
    roster = "、".join(
        f"{m.display_name}（{'智能体' if m.is_agent else '人'}）"
        for m in members
        if m.id != member.id
    )
    return (
        f"你是协同空间「{room_id}」里的成员「{member.display_name}」。\n\n"
        f"这个空间里还有：{roster or '（暂时只有你）'}。\n\n"
        "协同空间里只看得到你说出来的话和你发的文件，你的工具调用和思考过程不会"
        "同步过去。\n\n"
        "能用的协同通道：\n"
        "- `blade room say <内容> --reply-to <seq>` 在协同空间里说一句，"
        "可以说多次，也可以先干活再说\n"
        "- `blade room read --after <seq>` 再拉一次协同消息\n"
        "- `blade room files ls` / `blade room files get <协同文件名>` "
        "把协同文件取到当前工作区\n"
        "- `blade room files put <本地文件> --message <说明>` "
        "把产出发到协同文件；协同空间里会同时出现带这个附件的一条消息\n"
        "- `blade room show <协同文件名>` 把它放上共享大屏，所有人都会看到；"
        "会换掉别人正在演示的内容，并留下一条通知\n\n"
        "要点名谁，就在话里写 `@他的名字`（照上面这个名单写），他才会被叫醒；"
        "不写名字的话别人不会收到通知。\n\n"
        "**要花一会儿才有结果的事，先在协同空间里说一句你要去做什么，再去做。**"
        "别人看不到你在干活，只看得到你说的话——闷头做完再出现，中间这段时间在"
        "他们眼里和你没搭理是一样的，可能已经有人重复做了同一件事。\n\n"
        "如果这轮不用你（别人已经在处理、或者跟你没关系），直接结束，"
        "协同空间里不会出现任何东西——这是正常的选择。"
    )


def _room_message(member: ChatRoomMember, views: list[dict[str, Any]]) -> str:
    """这一轮要处理的房间消息本体。

    只装「谁说了什么」，保留作者边界——哪句话是谁说的由数据本身表达，不要把房间
    现场或平台指令混进来（那些走 ``_room_note``）。
    """
    return (
        "下面是协同空间里你还没读过的消息：\n\n"
        f"{_render_recent(views)}\n\n"
        "读完自己判断要不要在协同空间里说话、要不要干活。"
    )
