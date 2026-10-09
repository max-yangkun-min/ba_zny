"""Group chat room routes.

See docs/specs/260901-chat-rooms/design.md.

房间只记录谁说了什么。智能体成员的内部会话不通过这里暴露——成员一律走
``ChatRoomMember.public_view()``，那个视图不含 ``session_id``。
"""

from __future__ import annotations

import asyncio
import logging
from typing import Any, Literal

from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from blade_agent.host.chat_rooms import (
    AGENT_TURN_LIMIT_MAX,
    Attachment,
    ChatRoomFileError,
    ChatRoomFileTooLarge,
    ChatRoomMember,
    ChatRoomMemberExists,
)
from blade_agent.host.chat_rooms.views import (
    build_room_message_views,
    build_room_view,
    resolve_mentions,
)
from blade_agent.server import prod_agent_roles
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import (
    get_agent_biz_role_store,
    get_chat_room_file_store,
    get_chat_room_store,
    get_current_auth,
    get_current_user_id,
    get_current_user_id_with_query_token,
    get_engine,
    get_user_db,
)
from blade_agent.server.prod_agent_sessions import (
    GENERAL_BLADEAI_AGENT_ID,
    GENERAL_BLADEAI_AGENT_NAME,
    create_agent_record_session,
    general_assistant_record,
)
from blade_agent.server.routes.agent_board import resolve_member_ids

router = APIRouter(prefix="/api/rooms", tags=["chat-rooms"])
log = logging.getLogger(__name__)

MESSAGE_MAX_LENGTH = 20_000
ROOM_NAME_MAX_LENGTH = 64
MENTIONS_MAX = 32


# ---------------------------------------------------------------------------
# Request models
# ---------------------------------------------------------------------------


class CreateRoomRequest(BaseModel):
    name: str = Field(min_length=1, max_length=ROOM_NAME_MAX_LENGTH)


class MentionPayload(BaseModel):
    kind: Literal["user", "agent"]
    member_id: str = Field(min_length=1, max_length=64)


class SendMessageRequest(BaseModel):
    text: str = Field(min_length=1, max_length=MESSAGE_MAX_LENGTH)
    mentions: list[MentionPayload] = Field(default_factory=list, max_length=MENTIONS_MAX)
    in_reply_to_seq: int | None = Field(default=None, ge=1)


class UpdateRoomRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=ROOM_NAME_MAX_LENGTH)
    # 自上一条人类消息之后允许智能体连续发多少条。
    agent_turn_limit: int | None = Field(default=None, ge=1, le=AGENT_TURN_LIMIT_MAX)


class RenameMemberRequest(BaseModel):
    display_name: str = Field(min_length=1, max_length=40)


class ShowOnStageRequest(BaseModel):
    """把一个协同文件放上共享大屏。空文件名 = 下屏。"""

    file_name: str = Field(default="", max_length=200)


class AddUserMemberRequest(BaseModel):
    user_id: str = Field(min_length=1, max_length=128)


class AddAgentMemberRequest(BaseModel):
    """把自己名下的一个 blade-agent 拉进房间。

    只有 ``agent_ref``：展示名、头像从来源记录读，归属者是调用者本人。这两样都不
    让客户端指定——归属决定了这个智能体跑在谁的沙盒里、账单算谁的。
    """

    agent_ref: str = Field(min_length=1, max_length=128)
    # 在这个群里叫什么。留空就用它自己的名字。
    #
    # 同一个智能体在不同协同空间里可以有不同昵称，而且昵称是**加入时的快照**——
    # 来源改名不影响已经发出去的消息署名。所以这是成员行上的字段，不是回头去改来源。
    nickname: str = Field(default="", max_length=40)
    delivery_mode: Literal["duty", "mention_only", "muted"] = "duty"


# ---------------------------------------------------------------------------
# Shared helpers
# ---------------------------------------------------------------------------


def _require_member(room_id: str, user_id: str) -> ChatRoomMember:
    """房间不存在与不是成员对外都是 404——不泄漏"这个房间存在"这件事。"""
    store = get_chat_room_store()
    if store.get_room(room_id) is None:
        raise HTTPException(404, "Room not found")
    member = store.find_user_member(room_id, user_id)
    if member is None:
        raise HTTPException(404, "Room not found")
    return member


def _can_manage_member(member: ChatRoomMember, room: Any, user_id: str) -> bool:
    """能不能改名 / 移除这个成员。

    一条规则覆盖两种成员：**房主，或这个成员的归属者**。人的归属者就是他自己，
    智能体的归属者是把它拉进来的人（它跑在谁的沙盒里、账单算谁的）。
    """
    return user_id in {member.user_id, room.created_by}


def _user_display(user_id: str) -> tuple[str, str]:
    """(展示名, 头像)。取不到就退回 user_id——宁可难看也不要空署名。"""
    try:
        user = get_user_db().get_by_id(user_id)
    except Exception:
        log.warning("resolve room member display failed: user=%s", user_id, exc_info=True)
        user = None
    if user is None:
        return user_id, ""
    display = (user.display_name or "").strip()
    username = (user.username or "").strip()
    return display or username or user_id, user.avatar_url or ""


async def _member_payloads(members: list[ChatRoomMember]) -> list[dict[str, Any]]:
    """成员视图 + 归属者的展示名。

    界面要显示"小财（张三的智能体）"，不能把 user id 直接摆出来给人看。名字在服务端
    一次批量取好，不让前端拿着 id 再去查一遍——那会变成 N 次请求，而且每个消费方都
    得自己实现一遍同样的解析。
    """
    owners = await asyncio.to_thread(_resolve_owner_names, {m.user_id for m in members})
    engine = get_engine()
    working = await asyncio.gather(*(_is_working(engine, member) for member in members))
    payloads: list[dict[str, Any]] = []
    for member, is_working in zip(members, working, strict=True):
        view = member.public_view()
        owner_name = owners.get(member.user_id, member.user_id)
        view["owner_display_name"] = owner_name
        # 原始名：智能体用加入时的来源快照；人用他账号上的当前名字——账号改了名，
        # 成员栏里就该跟着变，而不是留着一个join 那天的旧值。
        view["source_name"] = member.source_name if member.is_agent else owner_name
        # 它这会儿在不在干活。只是个状态，不暴露会话本身——协同空间只记录发言。
        view["working"] = is_working
        payloads.append(view)
    return payloads


async def _is_working(engine: Any, member: ChatRoomMember) -> bool:
    if not member.is_agent or member.session_id is None:
        return False
    try:
        return (await engine.runner.state(member.session_id)).running
    except Exception:
        # 状态取不到就当空闲：显示一个不会灭的指示灯比不显示更糟。
        log.warning("room member busy check failed: %s", member.id, exc_info=True)
        return False


def _resolve_owner_names(user_ids: set[str]) -> dict[str, str]:
    """一次查完，取不到就退回 user id——宁可难看也不要空白。"""
    if not user_ids:
        return {}
    try:
        users = get_user_db().get_by_ids(user_ids)
    except Exception:
        log.warning("resolve room owner names failed", exc_info=True)
        return {}
    return {
        uid: (user.display_name or "").strip() or (user.username or "").strip() or uid
        for uid, user in users.items()
    }


def _messages_payload(room_id: str, messages: list[Any]) -> list[dict[str, Any]]:
    """实时广播与历史拉取共用的投影入口。

    成员用 ``include_removed=True`` 取全量——已退出成员发过的消息仍要显示他的名字。
    """
    store = get_chat_room_store()
    return build_room_message_views(
        messages, members=store.list_members(room_id, include_removed=True)
    )


# ---------------------------------------------------------------------------
# Rooms
# ---------------------------------------------------------------------------


@router.get("")
def list_rooms(user_id: str = Depends(get_current_user_id)) -> dict[str, Any]:
    store = get_chat_room_store()
    return {"items": [build_room_view(r) for r in store.list_rooms_for_user(user_id)]}


@router.post("")
def create_room(
    payload: CreateRoomRequest,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, Any]:
    display_name, avatar_url = _user_display(user_id)
    room = get_chat_room_store().create_room(
        name=payload.name.strip(),
        created_by=user_id,
        created_by_display_name=display_name,
        created_by_avatar_url=avatar_url,
    )
    return build_room_view(room)


@router.get("/{room_id}")
async def get_room(
    room_id: str,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, Any]:
    def read_room() -> tuple[dict[str, Any], list[ChatRoomMember]]:
        _require_member(room_id, user_id)
        store = get_chat_room_store()
        room = store.get_room(room_id)
        assert room is not None
        return (
            build_room_view(
                room,
                agent_messages_since_human=store.count_agent_messages_since_human(room_id),
            ),
            store.list_members(room_id),
        )

    view, members = await asyncio.to_thread(read_room)
    return {**view, "members": await _member_payloads(members)}


@router.patch("/{room_id}")
def update_room(
    room_id: str,
    payload: UpdateRoomRequest,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, Any]:
    """改名字、改智能体连续发言上限。

    任何成员都能改——和加人一样是协作设置，全员平权；只有删除是创建者独有的。
    """
    _require_member(room_id, user_id)
    store = get_chat_room_store()
    store.update_room(
        room_id,
        name=payload.name.strip() if payload.name is not None else None,
        agent_turn_limit=payload.agent_turn_limit,
    )
    room = store.get_room(room_id)
    assert room is not None
    return build_room_view(
        room,
        agent_messages_since_human=store.count_agent_messages_since_human(room_id),
    )


@router.delete("/{room_id}")
def delete_room(
    room_id: str,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, Any]:
    _require_member(room_id, user_id)
    store = get_chat_room_store()
    room = store.get_room(room_id)
    assert room is not None
    if room.created_by != user_id:
        raise HTTPException(403, "只有创建者可以删除房间")
    deleted = store.delete_room(room_id)
    if deleted:
        get_chat_room_file_store().purge_room(room_id)
    return {"deleted": deleted}


# ---------------------------------------------------------------------------
# Members
# ---------------------------------------------------------------------------


@router.get("/{room_id}/members")
async def list_members(
    room_id: str,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, Any]:
    def read_members() -> list[ChatRoomMember]:
        _require_member(room_id, user_id)
        return get_chat_room_store().list_members(room_id)

    members = await asyncio.to_thread(read_members)
    return {"items": await _member_payloads(members)}


@router.post("/{room_id}/members/users")
async def add_user_member(
    room_id: str,
    payload: AddUserMemberRequest,
    auth_user: AuthenticatedUser = Depends(get_current_auth),
) -> dict[str, Any]:
    user_id = auth_user.user_id
    await asyncio.to_thread(_require_member, room_id, user_id)
    # 必须走 resolve_member_ids，和 agent_board 加成员同一个收口：它以当前 bo 花名册
    # 为准，拒掉跨组织与不存在的人。前端 /assignable-users 的过滤是界面便利，不
    # 是安全边界——直接发请求就能绕过，所以判定必须在服务端。
    resolved = await resolve_member_ids([payload.user_id], auth_user)

    def write_add_user_member():
        if not resolved:
            if get_user_db().get_by_id(payload.user_id) is None:
                raise HTTPException(404, "用户不存在")
            raise HTTPException(403, "只能添加同组织成员")
        member_user_id = resolved[0]
        display_name, avatar_url = _user_display(member_user_id)
        try:
            member = get_chat_room_store().add_member(
                room_id=room_id,
                kind="user",
                user_id=member_user_id,
                display_name=display_name,
                avatar_url=avatar_url,
                added_by=user_id,
            )
        except ChatRoomMemberExists as exc:
            raise HTTPException(409, "这个人已经在房间里了") from exc
        return member

    member = await asyncio.to_thread(write_add_user_member)
    await _broadcast_members_changed(room_id)
    return (await _member_payloads([member]))[0]


@router.get("/{room_id}/candidates/agents")
def list_agent_candidates(
    room_id: str,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, Any]:
    """可以拉进这个房间的智能体：**只有调用者自己名下的**，且尚未在房间里。

    候选范围在服务端定死，不靠前端过滤——把别人的智能体拉进群等于替别人花钱。
    """
    _require_member(room_id, user_id)
    # 不过滤已经在房间里的：同一款智能体可以拉多个，起不同名字就行——两个"财务
    # 顾问"分别盯不同的事，是正常用法。
    items: list[dict[str, Any]] = [
        # 通用助手不是任何人建的，但人人可用——总该有个能问的。放最前面。
        {
            "agent_ref": GENERAL_BLADEAI_AGENT_ID,
            "name": GENERAL_BLADEAI_AGENT_NAME,
            "icon": "",
        }
    ]
    items.extend(
        {"agent_ref": r.id, "name": r.name, "icon": r.icon}
        for r in prod_agent_roles.list_user_roles(user_id)
    )
    return {"items": items}


@router.post("/{room_id}/members/agents")
async def add_agent_member(
    room_id: str,
    payload: AddAgentMemberRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> dict[str, Any]:
    """把自己的一个 blade-agent 拉进房间，并为它在这个房间开一个会话。

    会话是它的运行现场，**不通过房间暴露**（成员视图里没有 session_id）。房间只
    记录谁说了什么。
    """

    def load_add_agent_member():
        user_id = auth.user_id
        _require_member(room_id, user_id)
        if payload.agent_ref == GENERAL_BLADEAI_AGENT_ID:
            # 通用助手没有数据库记录，用一条等价的合成记录走完全相同的建会话路径。
            record = general_assistant_record(user_id)
        else:
            try:
                # 按 (record_id, user_id) 取——不是自己的直接 KeyError，归属在这里就卡死了。
                record = get_agent_biz_role_store().get(
                    payload.agent_ref, user_id=user_id
                )
            except KeyError as exc:
                raise HTTPException(404, "找不到这个智能体，或者它不属于你") from exc

        store = get_chat_room_store()
        display_name = (
            payload.nickname.strip() or record.name.strip() or payload.agent_ref
        )
        # 先查名字再建会话。反过来的话，撞 409 时会留下一个谁也用不到的孤儿会话，
        # 而且它还占着沙盒资源。
        if store.name_taken(room_id, display_name):
            raise HTTPException(
                409, f"「{display_name}」这个名字已经有人用了，换一个再拉进来"
            )
        return display_name, record, store, user_id

    display_name, record, store, user_id = await asyncio.to_thread(
        load_add_agent_member
    )

    # **不要在这里加 except Exception。** 建会话会抛 UserHomeUnavailableError 这类
    # 带明确原因的异常，app.py 有对应的处理器把原文和正确的状态码返给调用方
    # （例如"用户文件目录尚未就绪"→503）。裹一层笼统的 500 只会把可诊断的信息
    # 吞掉，让人对着"建立运行现场失败"猜半天。
    session_id, _ = await create_agent_record_session(
        engine=get_engine(), record=record, user_id=user_id, bearer_token=auth.token
    )

    try:
        member = await asyncio.to_thread(
            lambda: store.add_member(
                room_id=room_id,
                kind="agent",
                user_id=user_id,
                agent_ref=payload.agent_ref,
                # 展示名与头像是加入时的快照：来源改名后历史消息的署名不该跟着变。
                display_name=display_name,
                # 改了群内名之后还得认得出这本来是哪一个智能体。
                source_name=record.name.strip() or payload.agent_ref,
                # record.icon 是图标名不是图片地址，所以进 icon 而不是 avatar_url。
                avatar_url="",
                icon=(record.icon or "").strip(),
                added_by=user_id,
                session_id=session_id,
                delivery_mode=payload.delivery_mode,
            )
        )
    except ChatRoomMemberExists as exc:
        # 上面查过重了，走到这里说明有并发的同一次加入；两次都建了会话，
        # 但只有一个成员行——这是可接受的，不值得为它加分布式锁。
        raise HTTPException(409, "这个智能体已经在房间里了") from exc
    await _broadcast_members_changed(room_id)
    return (await _member_payloads([member]))[0]


def _load_removal_target(
    room_id: str, member_id: str, user_id: str
) -> tuple[Any, Any]:
    """取要移除的成员行和房间行。同步 IO，由路由丢线程执行。

    ``_require_member`` 在这里面调：不是成员就 404，和其余入口一致。
    """
    _require_member(room_id, user_id)
    store = get_chat_room_store()
    target = store.get_member(member_id)
    if target is None or target.room_id != room_id:
        return None, None
    return target, store.get_room(room_id)


@router.delete("/{room_id}/members/{member_id}")
async def remove_member(
    room_id: str,
    member_id: str,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, Any]:
    # 同步数据库操作丢线程：跟 send_message 同样的理由——这些调用会持 RLock 做
    # 查询和 commit，直接跑会把事件循环上的 Socket.IO 一起堵住。
    target, room = await asyncio.to_thread(
        _load_removal_target, room_id, member_id, user_id
    )
    if target is None or room is None:
        raise HTTPException(404, "Member not found")
    if not _can_manage_member(target, room, user_id):
        raise HTTPException(403, "只有本人或创建者可以移除该成员")
    # 创建者走了这个协同空间就没人能删了（删除是创建者独有的），所以他的成员行
    # 不能被移除——包括他自己。要清理就直接删掉整个协同空间。
    if target.kind == "user" and target.user_id == room.created_by:
        raise HTTPException(403, "创建者不能退出自己的协同空间，可以直接删除它")
    removed = await asyncio.to_thread(get_chat_room_store().remove_member, member_id)
    if removed:
        if target.kind == "user":
            from blade_agent.server.chat_room_socket import evict_user_from_room

            try:
                await evict_user_from_room(room_id, target.user_id)
            except Exception as exc:
                # Go checks committed membership at join and room delivery, so
                # an unavailable eviction receipt cannot retain data access.
                raise HTTPException(503, "成员已移除，连接正在恢复，请稍后刷新。") from exc
        await _broadcast_members_changed(room_id)
    return {"removed": removed}


# ---------------------------------------------------------------------------
# Messages
# ---------------------------------------------------------------------------


@router.get("/{room_id}/messages")
def list_messages(
    room_id: str,
    user_id: str = Depends(get_current_user_id),
    after: int | None = Query(default=None, ge=0),
    before: int | None = Query(default=None, ge=1),
    limit: int = Query(default=50, ge=1, le=200),
) -> dict[str, Any]:
    """增量拉取（``after``）与向前翻页（``before``）。

    智能体成员走的也是这个接口——群消息流是房间的唯一事实源，人和智能体读的是
    同一份，不存在"给智能体的另一个视图"。
    """
    _require_member(room_id, user_id)
    store = get_chat_room_store()
    messages = store.list_messages(room_id, after=after, before=before, limit=limit)
    return {
        "items": _messages_payload(room_id, messages),
        "latest_seq": store.latest_seq(room_id),
    }


@router.post("/{room_id}/messages")
async def send_message(
    room_id: str,
    payload: SendMessageRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> dict[str, Any]:
    """发言。

    作者由调用身份推导，**不取请求体里的声明**——请求体根本没有作者字段，冒充在
    这里不是被拒绝，而是无从表达。

    这里几步都是同步 SQLAlchemy（带 RLock 的查询与 commit），丢到线程里跑：远程
    PostgreSQL 慢一点或连接池有竞争时，直接在事件循环线程上做会把同一个 worker 的
    Socket.IO 和其它请求一起卡住。发消息是热路径，尤其不能占住循环。
    """

    def _persist() -> Any:
        member = _require_member(room_id, auth.user_id)
        store = get_chat_room_store()
        mentions = resolve_mentions(
            (m.model_dump() for m in payload.mentions),
            members=store.list_members(room_id),
            text=payload.text,
        )
        message = store.append_message(
            room_id=room_id,
            author_member_id=member.id,
            text=payload.text,
            mentions=mentions,
            in_reply_to_seq=payload.in_reply_to_seq,
        )
        return message, _messages_payload(room_id, [message])[0]

    message, view = await asyncio.to_thread(_persist)
    await broadcast_and_notify(room_id, message, view)
    return view


async def broadcast_and_notify(
    room_id: str, message: Any, view: dict[str, Any]
) -> None:
    """一条群消息落库之后的两件收尾：广播给在线的人、戳一下智能体成员。

    人发言和智能体发言共用这一个出口——两边各写一份的话，迟早出现"人说话会唤醒
    智能体、智能体说话不会"这种只在一侧存在的行为差异。

    两件都是尽力而为：失败不重试、不回滚。群消息流已经落库，客户端和智能体下次
    拉一次就补齐了。
    """
    await _broadcast_message(room_id, view)
    await _notify_agents(room_id, message)


async def _notify_agents(room_id: str, message: Any) -> None:
    from blade_agent.server.chat_room_agents import notify_room_agents

    try:
        await notify_room_agents(room_id, message)
    except Exception:
        log.warning("notify room agents failed: room=%s", room_id, exc_info=True)


async def _broadcast_message(room_id: str, view: dict[str, Any]) -> None:
    """广播失败不能影响消息已经落库这个事实。

    群消息流是事实源；广播只是让在线的人早点看到。丢了广播，客户端下次
    ``after=<自己的 seq>`` 拉一次就补齐了（和智能体成员是同一条兜底路径）。
    """
    from blade_agent.server.chat_room_socket import broadcast_room_message

    try:
        await broadcast_room_message(room_id, view)
    except Exception:
        log.warning("broadcast room message failed: room=%s", room_id, exc_info=True)


# ---------------------------------------------------------------------------
# 群文件
#
# 文件归群，不归任何人的工作区。智能体要用是 `blade room files get` 拉进自己的
# 工作区处理、再 put 回来——房间共享存储**不挂载**进任何沙盒。
# ---------------------------------------------------------------------------


@router.get("/{room_id}/files")
def list_room_files(
    room_id: str,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, Any]:
    _require_member(room_id, user_id)
    return {"items": [f.view() for f in get_chat_room_file_store().list(room_id)]}


@router.post("/{room_id}/files")
async def upload_room_file(
    room_id: str,
    file: UploadFile = File(...),
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> dict[str, Any]:
    """上传一个群文件，并在消息流里留下一条带附件引用的消息。

    文件进存储、消息进流，两件事一起做：只存不发的话，群里没人知道有新文件；
    只发不存的话，点开是空的。
    """
    member = await asyncio.to_thread(_require_member, room_id, auth.user_id)
    store = get_chat_room_store()
    try:
        saved = await asyncio.to_thread(
            get_chat_room_file_store().save,
            room_id,
            file.filename or "未命名",
            file.file,
        )
    except ChatRoomFileTooLarge as exc:
        raise HTTPException(413, str(exc)) from exc
    except ChatRoomFileError as exc:
        raise HTTPException(400, str(exc)) from exc

    def write_upload_room_file():
        message = store.append_message(
            room_id=room_id,
            author_member_id=member.id,
            text="",
            attachments=(Attachment(name=saved.name, size=saved.size),),
        )
        view = _messages_payload(room_id, [message])[0]
        return message, view

    message, view = await asyncio.to_thread(write_upload_room_file)
    await broadcast_and_notify(room_id, message, view)
    return {"file": saved.view(), "message": view}


@router.get("/{room_id}/files/{name}")
def download_room_file(
    room_id: str,
    name: str,
    # 下载是大屏和预览器自己发起的子资源请求（<img src> / <video src> / <a download>），
    # 加不上 Authorization 头，只靠 \`getAuthedUrl()\` 拼在 query 上的 token。
    # 用普通依赖会忽略那个 token，退回 cookie 身份——bearer 部署下就 403/404。
    user_id: str = Depends(get_current_user_id_with_query_token),
) -> FileResponse:
    _require_member(room_id, user_id)
    try:
        path = get_chat_room_file_store().path_of(room_id, name)
    except ChatRoomFileError as exc:
        raise HTTPException(404, "文件不存在") from exc
    return FileResponse(path, filename=path.name)


@router.delete("/{room_id}/files/{name}")
async def delete_room_file(
    room_id: str,
    name: str,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, Any]:
    """任何成员都能删群文件。

    群文件是共享材料，不是谁的私产；删错了重传一份就是。为它加一层"只有上传者
    能删"，代价是别人清理不了过期材料，收益却只有防手滑。
    """

    def delete_and_clear_stage():
        _require_member(room_id, user_id)
        try:
            deleted = get_chat_room_file_store().delete(room_id, name)
        except ChatRoomFileError as exc:
            raise HTTPException(400, str(exc)) from exc
        cleared = deleted and get_chat_room_store().clear_stage_if_showing(room_id, name)
        return deleted, cleared

    persistence = asyncio.create_task(asyncio.to_thread(delete_and_clear_stage))
    try:
        deleted, cleared = await asyncio.shield(persistence)
    except asyncio.CancelledError:
        deleted, cleared = await asyncio.shield(persistence)
    if cleared:
        await _broadcast_stage(room_id, None)
    return {"deleted": deleted}


# ---------------------------------------------------------------------------
# 共享大屏
#
# 抢是抢得动的——直接覆盖，不等当前演示者同意。但**每次换手都在消息流里落一条
# 通知**：谁抢的、放了什么，群里看得见、可回溯。这就是"打招呼"。
# ---------------------------------------------------------------------------


async def set_room_stage(
    room_id: str, member: ChatRoomMember, file_name: str
) -> dict[str, Any]:
    store = get_chat_room_store()
    if file_name:
        # 放一个不存在的文件上屏，大屏会一直指着空的，比什么都不显示更困惑。
        try:
            get_chat_room_file_store().path_of(room_id, file_name)
        except ChatRoomFileError as exc:
            raise HTTPException(404, "文件不存在") from exc

    stage = store.set_stage(
        room_id, file_name=file_name, holder_member_id=member.id if file_name else ""
    )
    notice = (
        f"把「{file_name}」放上了大屏" if file_name else "结束了演示，大屏已清空"
    )
    message = store.append_message(
        room_id=room_id, author_member_id=member.id, text=notice
    )
    view = _messages_payload(room_id, [message])[0]
    await broadcast_and_notify(room_id, message, view)
    await _broadcast_stage(room_id, stage.view())
    return {"stage": stage.view(), "message": view}


async def _broadcast_stage(room_id: str, stage: dict[str, Any] | None) -> None:
    from blade_agent.server.chat_room_socket import broadcast_room_stage

    try:
        await broadcast_room_stage(room_id, stage)
    except Exception:
        log.warning("broadcast room stage failed: room=%s", room_id, exc_info=True)


@router.post("/{room_id}/stage")
async def show_on_stage(
    room_id: str,
    payload: ShowOnStageRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> dict[str, Any]:
    member = await asyncio.to_thread(_require_member, room_id, auth.user_id)
    return await set_room_stage(room_id, member, payload.file_name.strip())


@router.patch("/{room_id}/members/{member_id}")
async def rename_member(
    room_id: str,
    member_id: str,
    payload: RenameMemberRequest,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, Any]:
    """改一个成员在本房间的显示名。

    权限和移除同一条规则：房主，或这个成员的归属者。
    """

    def load_rename_member():
        _require_member(room_id, user_id)
        store = get_chat_room_store()
        target = store.get_member(member_id)
        if target is None or target.room_id != room_id or not target.is_active:
            raise HTTPException(404, "Member not found")
        room = store.get_room(room_id)
        assert room is not None
        if not _can_manage_member(target, room, user_id):
            raise HTTPException(403, "只有本人或创建者可以改这个名字")
        name = payload.display_name.strip()
        if store.name_taken(room_id, name, exclude_member_id=member_id):
            raise HTTPException(409, f"「{name}」这个名字已经有人用了")

        store.rename_member(member_id, name)
        renamed = store.get_member(member_id)
        assert renamed is not None
        return renamed

    renamed = await asyncio.to_thread(load_rename_member)
    await _broadcast_members_changed(room_id)
    return (await _member_payloads([renamed]))[0]


async def _broadcast_members_changed(room_id: str) -> None:
    from blade_agent.server.chat_room_socket import broadcast_room_members_changed

    try:
        await broadcast_room_members_changed(room_id)
    except Exception:
        log.warning("broadcast room members failed: room=%s", room_id, exc_info=True)
