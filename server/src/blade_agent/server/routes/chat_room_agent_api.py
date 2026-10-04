"""房间对智能体的契约接口。

见 docs/specs/260901-chat-rooms/design.md §2。

**和人用的 `/api/rooms` 分开，是有意的。** 这一组就是契约本身：智能体只用得着这
几个动作，且三期给外部智能体加 room-scoped 凭据时，改的只有这一组的鉴权。混在
房间 API 里的话，那次改造会散到十几个端点上。

三个动作里只有第一个是智能体"受"的（通知走另一条路，一期是进程内调用）：

    GET  /api/room-agent/messages   群消息，不是它的历史。想拉就拉
    POST /api/room-agent/say        想说才调。可以 0 次、1 次、多次
    GET/POST /api/room-agent/files  群文件。拉进自己工作区处理，产出写回来

房间由 ``session_id`` 的成员绑定推导——智能体不传 room id，也就不可能说错房间。
"""

from __future__ import annotations

import asyncio
import logging
from typing import Any, Literal

from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from blade_agent.host.chat_rooms import (
    Attachment,
    ChatRoomFileError,
    ChatRoomFileTooLarge,
    ChatRoomMember,
)
from blade_agent.host.chat_rooms.views import (
    build_room_message_views,
    resolve_mentions,
)
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import (
    get_chat_room_file_store,
    get_chat_room_store,
    get_current_auth,
)

router = APIRouter(prefix="/api/room-agent", tags=["chat-rooms"])
log = logging.getLogger(__name__)

MESSAGE_MAX_LENGTH = 20_000
MENTIONS_MAX = 32


class MentionPayload(BaseModel):
    kind: Literal["user", "agent"]
    member_id: str = Field(min_length=1, max_length=64)


class SayRequest(BaseModel):
    """发言。没有作者字段——身份由 ``session_id`` 的成员绑定推导。"""

    session_id: str = Field(min_length=1, max_length=128)
    text: str = Field(min_length=1, max_length=MESSAGE_MAX_LENGTH)
    mentions: list[MentionPayload] = Field(default_factory=list, max_length=MENTIONS_MAX)
    # 它读到哪个位置就回的。界面据此标注"回复的是这条"。
    in_reply_to_seq: int | None = Field(default=None, ge=1)


def _resolve_member(session_id: str, user_id: str) -> ChatRoomMember:
    """按运行现场反查它是哪个房间里的哪个成员。

    要求两件事同时成立：这个 session 绑在某个房间的智能体成员上，且那个成员归
    调用者所有（沙盒里带的是归属者的 token）。任一不成立都是 404——不告诉调用方
    "有这么个成员但不是你的"。
    """
    store = get_chat_room_store()
    member = store.find_agent_member_by_session_id(session_id)
    if member is None or member.user_id != user_id:
        raise HTTPException(404, "这个会话不是任何房间里的智能体成员")
    return member


def _views(room_id: str, messages: list[Any]) -> list[dict[str, Any]]:
    store = get_chat_room_store()
    return build_room_message_views(
        messages, members=store.list_members(room_id, include_removed=True)
    )


@router.get("/messages")
def read_messages(
    session_id: str = Query(min_length=1, max_length=128),
    after: int | None = Query(default=None, ge=0),
    limit: int = Query(default=50, ge=1, le=200),
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> dict[str, Any]:
    """拉群消息。

    人和智能体读的是同一份——这里返回的形状和 ``/api/rooms/{id}/messages`` 逐字段
    相同，因为两边共用 ``build_room_message_views``。

    拉的时候可能已经有比通知时更新的消息，这不影响：平台只保证 seq 单调稳定，
    重复拿到同一条由调用方自己去重，也不为它冻结快照。
    """
    member = _resolve_member(session_id, auth.user_id)
    store = get_chat_room_store()
    messages = store.list_messages(member.room_id, after=after, limit=limit)
    return {
        "room_id": member.room_id,
        "member_id": member.id,
        "items": _views(member.room_id, messages),
        "latest_seq": store.latest_seq(member.room_id),
    }


@router.post("/say")
async def say(
    payload: SayRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> dict[str, Any]:
    """在群里说一句。

    不调这个就是听完不说话——群里和它自己的历史都不会留下痕迹。平台**不会**把它
    这一轮的最终回复自动投进群。
    """
    from blade_agent.server.routes.chat_rooms import broadcast_and_notify

    def load_say():
        member = _resolve_member(payload.session_id, auth.user_id)
        store = get_chat_room_store()
        mentions = resolve_mentions(
            (m.model_dump() for m in payload.mentions),
            members=store.list_members(member.room_id),
            text=payload.text,
        )
        message = store.append_message(
            room_id=member.room_id,
            author_member_id=member.id,
            text=payload.text,
            mentions=mentions,
            in_reply_to_seq=payload.in_reply_to_seq,
        )
        view = _views(member.room_id, [message])[0]
        return member, message, view

    member, message, view = await asyncio.to_thread(load_say)
    await broadcast_and_notify(member.room_id, message, view)
    return view


# ---------------------------------------------------------------------------
# 群文件
#
# 文件归群。智能体是**拉进自己工作区处理、再把产出写回来**，房间共享存储不挂载
# 进任何沙盒——这条边界不因为"方便"而打开。
# ---------------------------------------------------------------------------


@router.get("/files")
def list_files(
    session_id: str = Query(min_length=1, max_length=128),
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> dict[str, Any]:
    member = _resolve_member(session_id, auth.user_id)
    return {
        "room_id": member.room_id,
        "items": [f.view() for f in get_chat_room_file_store().list(member.room_id)],
    }


@router.get("/files/{name}")
def download_file(
    name: str,
    session_id: str = Query(min_length=1, max_length=128),
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> FileResponse:
    member = _resolve_member(session_id, auth.user_id)
    try:
        path = get_chat_room_file_store().path_of(member.room_id, name)
    except ChatRoomFileError as exc:
        raise HTTPException(404, "文件不存在") from exc
    return FileResponse(path, filename=path.name)


@router.post("/files")
async def upload_file(
    # session_id / text 走查询串而不是表单字段：这样 multipart 里只有 file 一个
    # 字段，CLI 可以直接用现成的 PostMultipart，不必给共用 client 加参数。
    session_id: str = Query(min_length=1, max_length=128),
    text: str = Query(default="", max_length=MESSAGE_MAX_LENGTH),
    file: UploadFile = File(...),
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> dict[str, Any]:
    """把一个产出放进群，并在消息流里留一条带附件引用的消息。

    和人上传走的是同一条路：文件进存储 + 消息进流。只存不发的话群里没人知道有
    新东西，等于白干。
    """
    from blade_agent.server.routes.chat_rooms import broadcast_and_notify

    member = await asyncio.to_thread(_resolve_member, session_id, auth.user_id)
    try:
        saved = await asyncio.to_thread(
            get_chat_room_file_store().save,
            member.room_id,
            file.filename or "未命名",
            file.file,
        )
    except ChatRoomFileTooLarge as exc:
        raise HTTPException(413, str(exc)) from exc
    except ChatRoomFileError as exc:
        raise HTTPException(400, str(exc)) from exc

    def write_upload_file():
        store = get_chat_room_store()
        message = store.append_message(
            room_id=member.room_id,
            author_member_id=member.id,
            text=text.strip(),
            attachments=(Attachment(name=saved.name, size=saved.size),),
        )
        view = _views(member.room_id, [message])[0]
        return message, view

    message, view = await asyncio.to_thread(write_upload_file)
    await broadcast_and_notify(member.room_id, message, view)
    return {"file": saved.view(), "message": view}


class ShowRequest(BaseModel):
    session_id: str = Field(min_length=1, max_length=128)
    file_name: str = Field(default="", max_length=200)


@router.post("/stage")
async def show_on_stage(
    payload: ShowRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> dict[str, Any]:
    """把一个协同文件放上共享大屏，所有人的屏幕跟着变。

    抢是抢得动的，但会在消息流里落一条通知——和人上屏走的是同一条路径，没有
    "智能体抢屏不用打招呼"这种只在一侧存在的差别。
    """
    from blade_agent.server.routes.chat_rooms import set_room_stage

    member = await asyncio.to_thread(_resolve_member, payload.session_id, auth.user_id)
    return await set_room_stage(member.room_id, member, payload.file_name.strip())
