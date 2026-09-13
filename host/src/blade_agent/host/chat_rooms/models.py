"""Domain models for group chat rooms.

See docs/specs/260901-chat-rooms/design.md.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Literal

MemberKind = Literal["user", "agent"]
DeliveryMode = Literal["duty", "mention_only", "muted"]

DELIVERY_MODES: frozenset[str] = frozenset({"duty", "mention_only", "muted"})
MEMBER_KINDS: frozenset[str] = frozenset({"user", "agent"})


@dataclass(frozen=True, slots=True)
class RoomStage:
    """共享大屏当前放着什么。

    ``file_name`` 为空 = 没人在演示。三个字段同生同灭，所以用一个值对象表达，
    而不是三个各自可空的字段——那样会出现"有人在演示但不知道演的什么"这种
    表达得出来、却没有意义的状态。
    """

    file_name: str
    holder_member_id: str
    since: str

    @property
    def is_live(self) -> bool:
        return bool(self.file_name)

    def view(self) -> dict[str, object] | None:
        if not self.is_live:
            return None
        return {
            "file_name": self.file_name,
            "holder_member_id": self.holder_member_id,
            "since": self.since,
        }


EMPTY_STAGE = RoomStage(file_name="", holder_member_id="", since="")

# 默认允许的连续智能体消息数。纯人讨论里几乎碰不到；全智能体轮转的场景（一轮
# 四五条）够走三四轮，撞上了再按房间调大。
DEFAULT_AGENT_TURN_LIMIT = 20
AGENT_TURN_LIMIT_MAX = 500


@dataclass(frozen=True, slots=True)
class ChatRoom:
    id: str
    name: str
    created_by: str
    created_at: str
    updated_at: str
    archived_at: str | None = None
    stage: RoomStage = EMPTY_STAGE
    """自上一条人类消息之后允许智能体连续发多少条。到顶停止自动唤醒。"""
    agent_turn_limit: int = DEFAULT_AGENT_TURN_LIMIT


@dataclass(frozen=True, slots=True)
class ChatRoomMember:
    id: str
    room_id: str
    kind: MemberKind
    user_id: str
    agent_ref: str
    session_id: str | None
    display_name: str
    """协同空间里大家怎么称呼它。可改，对话里用的就是这个。"""
    source_name: str
    """它本来叫什么（智能体来源名的快照）。人类成员为空，原始名实时从用户表取。"""
    avatar_url: str
    icon: str
    delivery_mode: DeliveryMode
    wake_prompt: str
    added_by: str
    joined_at: str
    removed_at: str | None = None

    @property
    def is_active(self) -> bool:
        return self.removed_at is None

    @property
    def is_agent(self) -> bool:
        return self.kind == "agent"

    def public_view(self) -> dict[str, object]:
        """成员对客户端的唯一视图。

        **不含 ``session_id``。** 房间只记录谁说了什么；智能体内部怎么跑是它自己
        的事，不往房间同步、也不从房间暴露。``session_id`` 是适配器的实现细节，
        泄漏出去就等于把"从群里点进别人的会话"这条路打开了，而那会开一个跨用户
        读会话的口子。

        走这个方法而不是 ``asdict()``：加新字段时默认不出现在客户端，要暴露得显式
        加进来——反过来（默认全暴露、记得剔除）迟早会漏。
        """
        return {
            "id": self.id,
            "kind": self.kind,
            "display_name": self.display_name,
            # 原始名：智能体是来源快照，人由服务层填成账号当前名字。
            "source_name": self.source_name,
            "avatar_url": self.avatar_url,
            # 智能体配的图标名（sparkles / briefcase…）。和 avatar_url 是两回事：
            # 那个必须是图片地址，这个是预设图标的名字。
            "icon": self.icon,
            # 归属者：人是他自己，智能体是拉它进来的人。界面据此标注"谁的智能体"，
            # 也让人看得见自己名下的智能体在替谁干活、账单算谁的。
            "owner_user_id": self.user_id,
            "delivery_mode": self.delivery_mode,
            "joined_at": self.joined_at,
            "removed_at": self.removed_at,
        }


@dataclass(frozen=True, slots=True)
class Mention:
    kind: MemberKind
    member_id: str


@dataclass(frozen=True, slots=True)
class Attachment:
    """群消息里的文件引用。文件本身在房间共享存储里，这里只留引用。"""

    name: str
    size: int


@dataclass(frozen=True, slots=True)
class ChatRoomMessage:
    id: str
    room_id: str
    seq: int
    author_member_id: str
    text: str
    mentions: tuple[Mention, ...] = field(default_factory=tuple)
    attachments: tuple[Attachment, ...] = field(default_factory=tuple)
    in_reply_to_seq: int | None = None
    created_at: str = ""
