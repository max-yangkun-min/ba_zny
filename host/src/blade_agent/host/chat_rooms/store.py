"""Group chat room store — SQLAlchemy ORM, dual SQLite/PG.

See docs/specs/260901-chat-rooms/design.md.

平台对消费方的唯一保证是 ``seq`` 在房间内单调递增且稳定。这里**不为任何成员保存
读取游标**——它自己记，用 ``after=<seq>`` 拉。
"""

from __future__ import annotations

import json
import sqlite3
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import sqlalchemy as sa
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from .. import db
from ..db_models import Base
from ..db_models import ChatRoom as ChatRoomRow
from ..db_models import ChatRoomMember as ChatRoomMemberRow
from ..db_models import ChatRoomBuiltinAgentState as ChatRoomBuiltinAgentStateRow
from ..db_models import ChatRoomMessage as ChatRoomMessageRow
from .models import (
    DELIVERY_MODES,
    MEMBER_KINDS,
    AGENT_TURN_LIMIT_MAX,
    DEFAULT_AGENT_TURN_LIMIT,
    EMPTY_STAGE,
    Attachment,
    ChatRoom,
    ChatRoomMember,
    ChatRoomMessage,
    Mention,
    RoomStage,
)

# 一次 seq 冲突重试的上限。冲突只发生在同一房间的并发写入之间，几个并发写者时
# 重试一两次就能拿到位置；给到 8 次是为了留出突发并发的余量，超过就报错而不是
# 无限重试——无限重试会把一次写入变成一个不会结束的请求。
_SEQ_RETRY_LIMIT = 8


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _new_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:16]}"


def _dump_mentions(mentions: tuple[Mention, ...]) -> str:
    return json.dumps(
        [{"kind": m.kind, "member_id": m.member_id} for m in mentions],
        ensure_ascii=False,
        separators=(",", ":"),
    )


def _load_mentions(raw: str | None) -> tuple[Mention, ...]:
    if not raw:
        return ()
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):
        return ()
    if not isinstance(parsed, list):
        return ()
    result: list[Mention] = []
    for item in parsed:
        if not isinstance(item, dict):
            continue
        kind = item.get("kind")
        member_id = item.get("member_id")
        if kind in {"user", "agent"} and isinstance(member_id, str) and member_id:
            result.append(Mention(kind=kind, member_id=member_id))
    return tuple(result)


def _dump_attachments(items: tuple[Attachment, ...]) -> str:
    return json.dumps(
        [{"name": a.name, "size": a.size} for a in items],
        ensure_ascii=False,
        separators=(",", ":"),
    )


def _load_attachments(raw: str | None) -> tuple[Attachment, ...]:
    if not raw:
        return ()
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):
        return ()
    if not isinstance(parsed, list):
        return ()
    out: list[Attachment] = []
    for item in parsed:
        if not isinstance(item, dict):
            continue
        name = item.get("name")
        size = item.get("size")
        if isinstance(name, str) and name:
            out.append(Attachment(name=name, size=int(size) if isinstance(size, int) else 0))
    return tuple(out)


class ChatRoomNotFound(KeyError):
    """房间不存在，或调用者不是它的成员——两者对外不区分。"""


def _name_taken(
    session: Any, room_id: str, display_name: str, *, exclude_member_id: str = ""
) -> bool:
    """房间里是否已经有人叫这个名字（只看活跃成员）。"""
    name = display_name.strip()
    if not name:
        return False
    query = session.query(ChatRoomMemberRow).filter(
        ChatRoomMemberRow.room_id == room_id,
        ChatRoomMemberRow.display_name == name,
        ChatRoomMemberRow.removed_at.is_(None),
    )
    if exclude_member_id:
        query = query.filter(ChatRoomMemberRow.id != exclude_member_id)
    return query.first() is not None


class ChatRoomMemberExists(ValueError):
    """这个人 / 这个智能体已经是房间的活跃成员了。"""


class ChatRoomStore:
    def __init__(self, db_path: Path, conn: sqlite3.Connection | None = None) -> None:
        self._db_path = db_path
        self._lock = threading.RLock()
        if conn is not None:
            engine = sa.create_engine(
                "sqlite://", creator=lambda: conn, poolclass=StaticPool, future=True
            )
            Base.metadata.create_all(engine, checkfirst=True)
            self._sessionmaker = sessionmaker(
                bind=engine, autoflush=False, expire_on_commit=False, future=True
            )
        else:
            self._sessionmaker = db.get_sessionmaker(db_path)

    # -- 房间 ---------------------------------------------------------------

    def create_room(
        self,
        *,
        name: str,
        created_by: str,
        created_by_display_name: str = "",
        created_by_avatar_url: str = "",
    ) -> ChatRoom:
        """建房，并在同一事务内把创建者加为成员。

        创建者的展示名要在这里就落下来：成员行上的 ``display_name`` 是加入时的
        快照，历史消息的署名靠它解析。留空的话建房者发的第一条消息就没有名字。
        """
        now = _now_iso()
        room_id = _new_id("room")
        with self._lock, self._sessionmaker() as s:
            s.add(
                ChatRoomRow(
                    id=room_id,
                    name=name,
                    created_by=created_by,
                    created_at=now,
                    updated_at=now,
                )
            )
            s.add(
                ChatRoomMemberRow(
                    id=_new_id("rm"),
                    room_id=room_id,
                    kind="user",
                    user_id=created_by,
                    agent_ref="",
                    session_id=None,
                    display_name=created_by_display_name,
                    source_name="",
                    avatar_url=created_by_avatar_url,
                    icon="",
                    delivery_mode="duty",
                    wake_prompt="",
                    added_by=created_by,
                    joined_at=now,
                )
            )
            s.commit()
        return ChatRoom(
            id=room_id,
            name=name,
            created_by=created_by,
            created_at=now,
            updated_at=now,
        )

    def get_room(self, room_id: str) -> ChatRoom | None:
        with self._lock, self._sessionmaker() as s:
            row = s.get(ChatRoomRow, room_id)
            return None if row is None else _room_of(row)

    def list_rooms_for_user(self, user_id: str) -> list[ChatRoom]:
        """返回该用户作为**活跃成员**参与的房间，最近更新在前。"""
        with self._lock, self._sessionmaker() as s:
            rows = (
                s.query(ChatRoomRow)
                .join(ChatRoomMemberRow, ChatRoomMemberRow.room_id == ChatRoomRow.id)
                .filter(
                    ChatRoomMemberRow.kind == "user",
                    ChatRoomMemberRow.user_id == user_id,
                    ChatRoomMemberRow.removed_at.is_(None),
                    ChatRoomRow.archived_at.is_(None),
                )
                .order_by(ChatRoomRow.updated_at.desc())
                .all()
            )
            return [_room_of(row) for row in rows]

    def set_stage(self, room_id: str, *, file_name: str, holder_member_id: str) -> RoomStage:
        """把一个协同文件放上共享大屏。空文件名 = 下屏。

        直接覆盖，不看当前是谁在演示——"抢"就是抢得动。打招呼由调用方在消息流里
        落一条通知完成，那才是让人看得见、可回溯的地方；在这里加个"必须先同意"
        会把它变成另一个东西（审批、超时、对方是智能体或离线怎么办）。
        """
        stage = (
            EMPTY_STAGE
            if not file_name
            else RoomStage(
                file_name=file_name, holder_member_id=holder_member_id, since=_now_iso()
            )
        )
        with self._lock, self._sessionmaker() as s:
            s.query(ChatRoomRow).filter(ChatRoomRow.id == room_id).update(
                {
                    "stage_file": stage.file_name,
                    "stage_holder_member_id": stage.holder_member_id,
                    "stage_since": stage.since,
                }
            )
            s.commit()
        return stage

    def clear_stage_if_showing(self, room_id: str, file_name: str) -> bool:
        """删掉的文件如果正在屏上，就把屏清掉。

        不然大屏会一直指着一个不存在的文件，点开是空的——比什么都不显示更让人
        困惑。
        """
        with self._lock, self._sessionmaker() as s:
            updated = (
                s.query(ChatRoomRow)
                .filter(
                    ChatRoomRow.id == room_id, ChatRoomRow.stage_file == file_name
                )
                .update(
                    {
                        "stage_file": "",
                        "stage_holder_member_id": "",
                        "stage_since": "",
                    }
                )
            )
            s.commit()
            return bool(updated)

    def update_room(
        self,
        room_id: str,
        *,
        name: str | None = None,
        agent_turn_limit: int | None = None,
    ) -> None:
        values: dict[str, object] = {}
        if name is not None:
            values["name"] = name
        if agent_turn_limit is not None:
            # 夹在 [1, 上限]：0 会让智能体一句话也说不出来（第一条就到顶），
            # 而无上限就等于把这道闸门拆了。
            values["agent_turn_limit"] = max(
                1, min(int(agent_turn_limit), AGENT_TURN_LIMIT_MAX)
            )
        if not values:
            return
        values["updated_at"] = _now_iso()
        with self._lock, self._sessionmaker() as s:
            s.query(ChatRoomRow).filter(ChatRoomRow.id == room_id).update(values)
            s.commit()

    def delete_room(self, room_id: str) -> bool:
        """硬删房间。成员与消息靠外键级联清理。"""
        with self._lock, self._sessionmaker() as s:
            # SQLite 默认不强制外键，显式删子表，两个后端行为一致。
            s.query(ChatRoomMessageRow).filter(
                ChatRoomMessageRow.room_id == room_id
            ).delete(synchronize_session=False)
            s.query(ChatRoomMemberRow).filter(
                ChatRoomMemberRow.room_id == room_id
            ).delete(synchronize_session=False)
            deleted = (
                s.query(ChatRoomRow)
                .filter(ChatRoomRow.id == room_id)
                .delete(synchronize_session=False)
            )
            s.commit()
            return bool(deleted)

    # -- 成员 ---------------------------------------------------------------

    def add_member(
        self,
        *,
        room_id: str,
        kind: str,
        user_id: str,
        display_name: str,
        added_by: str,
        source_name: str = "",
        agent_ref: str = "",
        avatar_url: str = "",
        icon: str = "",
        session_id: str | None = None,
        delivery_mode: str = "duty",
        wake_prompt: str = "",
    ) -> ChatRoomMember:
        """加成员。

        ``user_id`` 对两种成员的含义不同，但都是"这个成员算谁的"：

        * ``kind="user"``：这个人自己。
        * ``kind="agent"``：**拉它进来的人**——谁拉的就是谁的。智能体是 BA loop +
          Solution 的包装（``AgentBizRole``），一个人名下可以有若干个。它的会话建在
          归属者名下、跑在归属者的沙盒里、LLM 成本也记在归属者头上，所以归属必须
          落成一个显式字段，不能靠 ``added_by`` 推。

        两种成员的查重规则不一样，因为能控制的东西不一样：

        * **人**：同一个人不能加两次。不挡的话 ``find_user_member`` 会在第二次加人
          之后直接抛 ``MultipleResultsFound``——而且是在**读**的时候炸，跟写的时候
          差着十万八千里。不查名字：账号名重不重不是我们能决定的。
        * **智能体**：同一款可以加多个，**名字不能重**。名字是加的时候自己起的，
          所以这条挡得住；两个一模一样的成员摆在名单里，谁也分不清该 @ 哪个。

        只看活跃成员，所以移除之后可以重新加（需求 1.7）。
        """
        if delivery_mode not in DELIVERY_MODES:
            raise ValueError(f"unknown delivery_mode: {delivery_mode}")
        if kind not in MEMBER_KINDS:
            raise ValueError(f"unknown member kind: {kind}")
        if kind == "agent" and not agent_ref:
            raise ValueError("agent member requires agent_ref")
        now = _now_iso()
        member_id = _new_id("rm")
        with self._lock, self._sessionmaker() as s:
            if kind == "user":
                duplicate = (
                    s.query(ChatRoomMemberRow)
                    .filter(
                        ChatRoomMemberRow.room_id == room_id,
                        ChatRoomMemberRow.kind == "user",
                        ChatRoomMemberRow.user_id == user_id,
                        ChatRoomMemberRow.removed_at.is_(None),
                    )
                    .first()
                )
                if duplicate is not None:
                    raise ChatRoomMemberExists(f"已经在房间里了: {user_id}")
            elif _name_taken(s, room_id, display_name):
                raise ChatRoomMemberExists(f"这个名字已经有人用了: {display_name}")
            row = ChatRoomMemberRow(
                id=member_id,
                room_id=room_id,
                kind=kind,
                user_id=user_id,
                agent_ref=agent_ref,
                session_id=session_id,
                display_name=display_name,
                source_name=source_name,
                avatar_url=avatar_url,
                icon=icon,
                delivery_mode=delivery_mode,
                wake_prompt=wake_prompt,
                added_by=added_by,
                joined_at=now,
            )
            s.add(row)
            try:
                s.commit()
            except IntegrityError as exc:
                # 预查和插入之间隔着另一个 worker 的话，预查挡不住。唯一索引会拦下来，
                # 这里把它翻译回同一个领域异常——上层已经知道怎么处理它（409），
                # 让它冒成 500 只会把实情藏起来。
                s.rollback()
                if kind == "user":
                    raise ChatRoomMemberExists(f"已经在房间里了: {user_id}") from exc
                raise ChatRoomMemberExists(f"这个名字已经有人用了: {display_name}") from exc
            return _member_of(row)

    def list_members(
        self, room_id: str, *, include_removed: bool = False
    ) -> list[ChatRoomMember]:
        """列出成员。

        ``include_removed=True`` 用于解析历史消息的署名——已移除成员的名字仍要
        显示出来，否则群里会出现一堆无名氏。
        """
        with self._lock, self._sessionmaker() as s:
            query = s.query(ChatRoomMemberRow).filter(
                ChatRoomMemberRow.room_id == room_id
            )
            if not include_removed:
                query = query.filter(ChatRoomMemberRow.removed_at.is_(None))
            rows = query.order_by(ChatRoomMemberRow.joined_at.asc()).all()
            return [_member_of(row) for row in rows]

    def get_member(self, member_id: str) -> ChatRoomMember | None:
        with self._lock, self._sessionmaker() as s:
            row = s.get(ChatRoomMemberRow, member_id)
            return None if row is None else _member_of(row)

    def find_user_member(self, room_id: str, user_id: str) -> ChatRoomMember | None:
        """该用户在这个房间的活跃成员行；不是成员返回 None。"""
        with self._lock, self._sessionmaker() as s:
            row = (
                s.query(ChatRoomMemberRow)
                .filter(
                    ChatRoomMemberRow.room_id == room_id,
                    ChatRoomMemberRow.kind == "user",
                    ChatRoomMemberRow.user_id == user_id,
                    ChatRoomMemberRow.removed_at.is_(None),
                )
                .order_by(ChatRoomMemberRow.joined_at.asc())
                .first()
            )
            return None if row is None else _member_of(row)

    def is_member(self, room_id: str, user_id: str) -> bool:
        return self.find_user_member(room_id, user_id) is not None

    def remove_member(self, member_id: str) -> bool:
        """软删：权限立即失效，历史消息与提及记录仍能解析出这个成员是谁。"""
        with self._lock, self._sessionmaker() as s:
            updated = (
                s.query(ChatRoomMemberRow)
                .filter(
                    ChatRoomMemberRow.id == member_id,
                    ChatRoomMemberRow.removed_at.is_(None),
                )
                .update({"removed_at": _now_iso()}, synchronize_session=False)
            )
            s.commit()
            return bool(updated)

    def name_taken(self, room_id: str, display_name: str, *, exclude_member_id: str = "") -> bool:
        with self._lock, self._sessionmaker() as s:
            return _name_taken(s, room_id, display_name, exclude_member_id=exclude_member_id)

    def rename_member(self, member_id: str, display_name: str) -> bool:
        """改这个成员在本房间的显示名。

        改的是成员行，不回头改来源——同一个智能体在别的房间、别的用途里不受影响。
        历史消息的署名会跟着变（署名是按当前成员行解析的），这是要的：人改了名字
        就是希望以后大家看到新名字，而不是留一半旧的。
        """
        with self._lock, self._sessionmaker() as s:
            updated = (
                s.query(ChatRoomMemberRow)
                .filter(
                    ChatRoomMemberRow.id == member_id,
                    ChatRoomMemberRow.removed_at.is_(None),
                )
                .update({"display_name": display_name}, synchronize_session=False)
            )
            s.commit()
            return bool(updated)

    def update_member(
        self,
        member_id: str,
        *,
        delivery_mode: str | None = None,
        wake_prompt: str | None = None,
        session_id: str | None = None,
    ) -> None:
        values: dict[str, object] = {}
        if delivery_mode is not None:
            if delivery_mode not in DELIVERY_MODES:
                raise ValueError(f"unknown delivery_mode: {delivery_mode}")
            values["delivery_mode"] = delivery_mode
        if wake_prompt is not None:
            values["wake_prompt"] = wake_prompt
        if session_id is not None:
            values["session_id"] = session_id
        if not values:
            return
        with self._lock, self._sessionmaker() as s:
            s.query(ChatRoomMemberRow).filter(
                ChatRoomMemberRow.id == member_id
            ).update(values, synchronize_session=False)
            s.commit()

    def find_agent_member_by_session(
        self, room_id: str, session_id: str
    ) -> ChatRoomMember | None:
        """按运行现场反查智能体成员。

        这是内置智能体"以自己的身份发言"的依据：它在沙盒里调 ``blade room say``
        时带的是自己的 session id，服务端据此推导作者。请求体里没有作者字段——冒充
        不是被拒绝，而是无从表达。
        """
        with self._lock, self._sessionmaker() as s:
            row = (
                s.query(ChatRoomMemberRow)
                .filter(
                    ChatRoomMemberRow.room_id == room_id,
                    ChatRoomMemberRow.kind == "agent",
                    ChatRoomMemberRow.session_id == session_id,
                    ChatRoomMemberRow.removed_at.is_(None),
                )
                .first()
            )
            return None if row is None else _member_of(row)

    def find_agent_member_by_session_id(self, session_id: str) -> ChatRoomMember | None:
        """只凭运行现场反查成员——调用方不必先知道自己在哪个房间。

        契约接口用它：智能体不传 room id，也就不可能说错房间。一个 session 只会绑
        一个房间成员，所以这里不需要消歧。
        """
        with self._lock, self._sessionmaker() as s:
            row = (
                s.query(ChatRoomMemberRow)
                .filter(
                    ChatRoomMemberRow.kind == "agent",
                    ChatRoomMemberRow.session_id == session_id,
                    ChatRoomMemberRow.removed_at.is_(None),
                )
                .first()
            )
            return None if row is None else _member_of(row)

    # -- 内置适配器自己的游标（不属于房间契约，见 db_models 的说明） -----------

    def builtin_ingested_seq(self, member_id: str) -> int:
        with self._lock, self._sessionmaker() as s:
            row = s.get(ChatRoomBuiltinAgentStateRow, member_id)
            return 0 if row is None else int(row.last_ingested_seq or 0)

    def set_builtin_ingested_seq(self, member_id: str, seq: int) -> None:
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            row = s.get(ChatRoomBuiltinAgentStateRow, member_id)
            if row is None:
                s.add(
                    ChatRoomBuiltinAgentStateRow(
                        member_id=member_id, last_ingested_seq=seq, updated_at=now
                    )
                )
            else:
                # 只前进不后退：并发投递下后完成的那次可能拿的是更早的位置，
                # 让它把游标拖回去会导致同一批消息被重复写进会话。
                row.last_ingested_seq = max(int(row.last_ingested_seq or 0), seq)
                row.updated_at = now
            s.commit()

    # -- 消息 ---------------------------------------------------------------

    def append_message(
        self,
        *,
        room_id: str,
        author_member_id: str,
        text: str,
        mentions: tuple[Mention, ...] = (),
        attachments: tuple[Attachment, ...] = (),
        in_reply_to_seq: int | None = None,
    ) -> ChatRoomMessage:
        """追加一条群消息，返回带 seq 的结果。

        seq 用 ``(room_id, seq)`` 唯一约束 + 冲突重试分配，不用全局自增列——PG 与
        SQLite 双后端下这是最简单且正确的做法。并发写入时后到的那个会撞唯一约束，
        重新读一次最大 seq 再试。
        """
        now = _now_iso()
        mentions_json = _dump_mentions(mentions)
        attachments_json = _dump_attachments(attachments)
        last_error: IntegrityError | None = None
        for _attempt in range(_SEQ_RETRY_LIMIT):
            with self._lock, self._sessionmaker() as s:
                current_max = (
                    s.query(sa.func.max(ChatRoomMessageRow.seq))
                    .filter(ChatRoomMessageRow.room_id == room_id)
                    .scalar()
                )
                seq = int(current_max or 0) + 1
                message_id = _new_id("rmsg")
                s.add(
                    ChatRoomMessageRow(
                        id=message_id,
                        room_id=room_id,
                        seq=seq,
                        author_member_id=author_member_id,
                        text=text,
                        mentions_json=mentions_json,
                        attachments_json=attachments_json,
                        in_reply_to_seq=in_reply_to_seq,
                        created_at=now,
                    )
                )
                try:
                    s.commit()
                except IntegrityError as exc:
                    s.rollback()
                    last_error = exc
                    continue
                s.query(ChatRoomRow).filter(ChatRoomRow.id == room_id).update(
                    {"updated_at": now}
                )
                s.commit()
                return ChatRoomMessage(
                    id=message_id,
                    room_id=room_id,
                    seq=seq,
                    author_member_id=author_member_id,
                    text=text,
                    mentions=mentions,
                    attachments=attachments,
                    in_reply_to_seq=in_reply_to_seq,
                    created_at=now,
                )
        raise RuntimeError(
            f"failed to allocate a message seq for room {room_id} "
            f"after {_SEQ_RETRY_LIMIT} attempts"
        ) from last_error

    def list_messages(
        self,
        room_id: str,
        *,
        after: int | None = None,
        before: int | None = None,
        limit: int = 50,
    ) -> list[ChatRoomMessage]:
        """按 seq 升序返回消息。

        ``after`` 用于增量拉取（智能体和重连的客户端都走这条）；``before`` 用于
        向前翻页——大群不要求一次拉全。
        """
        limit = max(1, min(limit, 200))
        with self._lock, self._sessionmaker() as s:
            query = s.query(ChatRoomMessageRow).filter(
                ChatRoomMessageRow.room_id == room_id
            )
            if after is not None:
                query = query.filter(ChatRoomMessageRow.seq > after)
            if before is not None:
                query = query.filter(ChatRoomMessageRow.seq < before)
            if before is not None and after is None:
                # 向前翻页取的是"紧挨着 before 的那一页"，所以先降序截断再翻回
                # 升序；直接升序 limit 会拿到房间最开头的一页。
                rows = (
                    query.order_by(ChatRoomMessageRow.seq.desc()).limit(limit).all()
                )
                rows = list(reversed(rows))
            else:
                rows = query.order_by(ChatRoomMessageRow.seq.asc()).limit(limit).all()
            return [_message_of(row) for row in rows]

    def latest_seq(self, room_id: str) -> int:
        with self._lock, self._sessionmaker() as s:
            value = (
                s.query(sa.func.max(ChatRoomMessageRow.seq))
                .filter(ChatRoomMessageRow.room_id == room_id)
                .scalar()
            )
            return int(value or 0)

    def count_agent_messages_since_human(self, room_id: str) -> int:
        """自最后一条人类消息之后，房间里已有多少条智能体消息。

        投递闸门用它决定要不要停止唤醒（见 design.md §6）。没有任何人类消息时，
        整个房间的智能体消息都算在内。
        """
        with self._lock, self._sessionmaker() as s:
            human_seq = (
                s.query(sa.func.max(ChatRoomMessageRow.seq))
                .join(
                    ChatRoomMemberRow,
                    ChatRoomMemberRow.id == ChatRoomMessageRow.author_member_id,
                )
                .filter(
                    ChatRoomMessageRow.room_id == room_id,
                    ChatRoomMemberRow.kind == "user",
                )
                .scalar()
            )
            query = (
                s.query(sa.func.count(ChatRoomMessageRow.id))
                .join(
                    ChatRoomMemberRow,
                    ChatRoomMemberRow.id == ChatRoomMessageRow.author_member_id,
                )
                .filter(
                    ChatRoomMessageRow.room_id == room_id,
                    ChatRoomMemberRow.kind == "agent",
                )
            )
            if human_seq is not None:
                query = query.filter(ChatRoomMessageRow.seq > int(human_seq))
            return int(query.scalar() or 0)


def _room_of(row: ChatRoomRow) -> ChatRoom:
    return ChatRoom(
        id=str(row.id),
        name=str(row.name),
        created_by=str(row.created_by),
        created_at=str(row.created_at),
        updated_at=str(row.updated_at),
        archived_at=None if row.archived_at is None else str(row.archived_at),
        agent_turn_limit=int(row.agent_turn_limit or DEFAULT_AGENT_TURN_LIMIT),
        stage=RoomStage(
            file_name=str(row.stage_file or ""),
            holder_member_id=str(row.stage_holder_member_id or ""),
            since=str(row.stage_since or ""),
        ),
    )


def _member_of(row: ChatRoomMemberRow) -> ChatRoomMember:
    return ChatRoomMember(
        id=str(row.id),
        room_id=str(row.room_id),
        kind="agent" if str(row.kind) == "agent" else "user",
        user_id=str(row.user_id),
        agent_ref=str(row.agent_ref or ""),
        session_id=None if row.session_id is None else str(row.session_id),
        display_name=str(row.display_name or ""),
        source_name=str(row.source_name or ""),
        avatar_url=str(row.avatar_url or ""),
        icon=str(row.icon or ""),
        delivery_mode=(
            str(row.delivery_mode)
            if str(row.delivery_mode) in DELIVERY_MODES
            else "duty"
        ),  # type: ignore[arg-type]
        wake_prompt=str(row.wake_prompt or ""),
        added_by=str(row.added_by),
        joined_at=str(row.joined_at),
        removed_at=None if row.removed_at is None else str(row.removed_at),
    )


def _message_of(row: ChatRoomMessageRow) -> ChatRoomMessage:
    return ChatRoomMessage(
        id=str(row.id),
        room_id=str(row.room_id),
        seq=int(row.seq),
        author_member_id=str(row.author_member_id),
        text=str(row.text or ""),
        mentions=_load_mentions(row.mentions_json),
        attachments=_load_attachments(row.attachments_json),
        in_reply_to_seq=(
            None if row.in_reply_to_seq is None else int(row.in_reply_to_seq)
        ),
        created_at=str(row.created_at),
    )
