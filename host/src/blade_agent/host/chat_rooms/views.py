"""房间对客户端与智能体的统一投影。

**实时广播与历史拉取必须走同一个 builder。** 这是本仓库返工最多的一类缺陷：
两条通道各写一份，早晚长出只在其中一条上才出现的字段差异。所以推给客户端的
`room:message` 和 `GET /rooms/{id}/messages` 返回的条目，都由
``build_room_message_view`` 产出，没有第二条路径。
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping

from .models import ChatRoom, ChatRoomMember, ChatRoomMessage, Mention

# 作者已经不在房间里（或者数据对不上）时的兜底署名。宁可显示"已退出的成员"，
# 也不要让一条历史消息变成无名氏——群聊里无名氏比退出成员更让人困惑。
UNKNOWN_AUTHOR_NAME = "已退出的成员"


def build_room_view(
    room: ChatRoom, *, agent_messages_since_human: int | None = None
) -> dict[str, object]:
    return {
        "id": room.id,
        "name": room.name,
        "created_by": room.created_by,
        "created_at": room.created_at,
        "updated_at": room.updated_at,
        # 没人在演示时是 null，前端据此回到"各看各的"。
        "stage": room.stage.view(),
        "agent_turn_limit": room.agent_turn_limit,
        # 已经攒了多少条。到顶就停止自动唤醒——界面据此给出提示，而不是让人
        # 对着一个突然不说话的协同空间猜。
        "agent_messages_since_human": agent_messages_since_human,
        "agent_paused": (
            agent_messages_since_human is not None
            and agent_messages_since_human >= room.agent_turn_limit
        ),
    }


def build_room_message_view(
    message: ChatRoomMessage,
    *,
    members: Mapping[str, ChatRoomMember],
) -> dict[str, object]:
    """一条群消息的唯一对外形状。

    ``members`` 要用 ``include_removed=True`` 取的全量成员表——已退出成员发过的
    消息仍要显示他的名字（需求 2.5）。
    """
    author = members.get(message.author_member_id)
    return {
        "id": message.id,
        "room_id": message.room_id,
        "seq": message.seq,
        "author": _author_view(message.author_member_id, author),
        "text": message.text,
        "mentions": [
            _mention_view(m.kind, m.member_id, members.get(m.member_id))
            for m in message.mentions
        ],
        "attachments": [
            {"name": a.name, "size": a.size} for a in message.attachments
        ],
        "in_reply_to_seq": message.in_reply_to_seq,
        "created_at": message.created_at,
    }


def build_room_message_views(
    messages: Iterable[ChatRoomMessage],
    *,
    members: Iterable[ChatRoomMember],
) -> list[dict[str, object]]:
    by_id = {m.id: m for m in members}
    return [build_room_message_view(msg, members=by_id) for msg in messages]


def _author_view(
    member_id: str, member: ChatRoomMember | None
) -> dict[str, object]:
    if member is None:
        return {
            "member_id": member_id,
            "kind": "user",
            "display_name": UNKNOWN_AUTHOR_NAME,
            "avatar_url": "",
            "icon": "",
            "owner_user_id": "",
            "removed": True,
        }
    return {
        "member_id": member.id,
        "kind": member.kind,
        "display_name": member.display_name,
        "avatar_url": member.avatar_url,
        "icon": member.icon,
        # 归属者：人是他自己，智能体是拉它进来的人。界面据此标"谁的智能体"。
        "owner_user_id": member.user_id,
        "removed": not member.is_active,
    }


def _mention_view(
    kind: str, member_id: str, member: ChatRoomMember | None
) -> dict[str, object]:
    """被提及成员的渲染形态。

    成员被移出房间后提及记录仍保留，但渲染成不可点击（需求 5.5）——所以这里带上
    ``removed``，让前端不必再去成员表里对一遍。
    """
    return {
        "kind": kind,
        "member_id": member_id,
        "display_name": (
            member.display_name if member is not None else UNKNOWN_AUTHOR_NAME
        ),
        "removed": member is None or not member.is_active,
    }


def resolve_mentions(
    refs: Iterable[Mapping[str, object]],
    *,
    members: Iterable[ChatRoomMember],
    text: str = "",
) -> tuple[Mention, ...]:
    """把一条消息里的提及落成房间里真实存在的成员。

    两个来源，合并去重：

    * **结构化引用**（``refs``）：网页端的选人菜单给的。
    * **正文里的 ``@名字``**（``text``）：智能体只能这么写——它没有选人菜单，
      让它去抄一串 ``rm_xxxx`` 既别扭又容易错。

    我一开始只认结构化引用、明确不从正文解析名字，理由是"重名、改名、退群会让
    文本匹配出错"。现在解析是安全的，因为三件事同时成立：**同一房间里显示名唯一**
    （加成员和改名都挡重名）、解析发生在发送那一刻、比对的是当时的活跃成员表。
    匹配不上就当没提及——和以前一样，不会凭空造出一个成员。

    另外两条不变：

    * ``kind`` 从成员行推导，不取引用里写的。取错了界面会把智能体渲染成人，
      而这个错在发出去之前没人看得见。
    * 不在房间里的引用直接丢掉，不是报错——一句话不该因为 @ 错了人整条发不出去。
    """
    active = [m for m in members if m.is_active]
    by_id = {m.id: m for m in active}
    resolved: list[Mention] = []
    seen: set[str] = set()

    def take(member_id: str) -> None:
        member = by_id.get(member_id)
        if member is None or member_id in seen:
            return
        seen.add(member_id)
        resolved.append(Mention(kind=member.kind, member_id=member_id))

    for ref in refs:
        member_id = ref.get("member_id")
        if isinstance(member_id, str):
            take(member_id)

    if text:
        # 逐个 ``@`` 位置只看**一个**成员：在该位置能匹配上的最长名字。
        #
        # 不能对每个成员各做一次 ``in`` 查询：「日本」和「日本海军」同时在房间时，
        # 正文里的 ``@日本海军`` 对两者都成立，两个成员都会被记成被提及（长名字
        # 优先只决定顺序，不消费已匹配的那段），于是智能体发一条话把两个都叫醒。
        #
        # 按显示名长度降序试，第一个匹配上的就占掉这一段，短名字不再重叠命中。
        ordered = sorted(active, key=lambda m: len(m.display_name), reverse=True)
        index = 0
        while index < len(text):
            if text[index] != "@":
                index += 1
                continue
            rest = text[index + 1 :]
            for member in ordered:
                name = member.display_name
                if name and rest.startswith(name):
                    take(member.id)
                    # 跳过整个 ``@名字``，后续位置不再重复匹配这一段。
                    index += 1 + len(name)
                    break
            else:
                index += 1

    return tuple(resolved)
