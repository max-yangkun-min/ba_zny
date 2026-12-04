"""用户问题反馈：用户提单、双方继续沟通、图片、以及推送到 PA 的 webhook。

两套权限边界：

- ``/api/feedback/*`` —— 当前登录用户的自己的反馈。所有查询都带 ``user_id`` 条件，
  不是"查出来再判断"，而是压根查不到别人的线程。
- ``/api/admin/feedback/*`` —— 通过 ``_require_admin``（``resolve_admin`` 唯一入口）
  判定的管理员，能看到所有人的反馈、回复、关闭，以及配置推送地址。

反馈不是智能体会话：这里不建 session、不进沙盒、不触发 runner。用户反馈的是产品
问题，要的是人来回沟通，而不是让助手先答一轮。
"""

from __future__ import annotations

import asyncio
from typing import Any, Literal

from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    File,
    Form,
    HTTPException,
    Query,
    Request,
    UploadFile,
)
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from blade_agent.server import deps, feedback_webhook
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.auth_setup import credential_purpose
from blade_agent.server.feedback_store import (
    ALLOWED_IMAGE_MIMES,
    MAX_BODY_CHARS,
    MAX_IMAGES_PER_MESSAGE,
    FeedbackError,
    FeedbackStore,
)

from .admin_env import _require_admin

router = APIRouter(prefix="/api/feedback", tags=["feedback"])
admin_router = APIRouter(prefix="/api/admin/feedback", tags=["admin-feedback"])


def _store() -> FeedbackStore:
    return deps.get_feedback_store()


def _guard(error: FeedbackError) -> HTTPException:
    return HTTPException(error.status, str(error))


def _gather_images(files: list[UploadFile]) -> list[tuple[str, str, Any]]:
    """只收图片。抓的是"上传的东西必须能安全地当图片显示"这条边界。

    JPG/PNG/GIF/WEBP 都是静态字节，不会像 SVG 那样带着脚本在反馈页里执行，
    所以白名单里不放 SVG。
    """
    if len(files) > MAX_IMAGES_PER_MESSAGE:
        raise HTTPException(400, f"每条反馈最多 {MAX_IMAGES_PER_MESSAGE} 张图片")
    images: list[tuple[str, str, Any]] = []
    for upload in files:
        mime = (upload.content_type or "").split(";")[0].strip().lower()
        if mime not in ALLOWED_IMAGE_MIMES:
            raise HTTPException(400, "只能上传 JPG、PNG、GIF 或 WEBP 图片")
        images.append((upload.filename or "图片", mime, upload.file))
    return images


def _thread_view(
    store: FeedbackStore, thread: Any, *, include_messages: bool
) -> dict[str, Any]:
    view = thread.view()
    if include_messages:
        view["messages"] = [item.view() for item in store.list_messages(thread.id)]
    return view


def _display_name(auth: AuthenticatedUser) -> str:
    claims = auth.claims if isinstance(auth.claims, dict) else {}
    for key in ("display_name", "name", "preferred_username", "email"):
        value = claims.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()[:120]
    return auth.user_id


# ------------------------------------------------------------------- 用户侧


#: 反馈列表一页的条数。分页放在服务端：客户端的条数上限只会安静地截断，
#: 用户看不到"还有更多"，也没法翻到更早的反馈。
DEFAULT_PAGE_SIZE = 20
MAX_PAGE_SIZE = 100


def _paging(page: int, page_size: int) -> tuple[int, int]:
    """把 1 起的页码换成 (limit, offset)。"""
    return page_size, (page - 1) * page_size


class FeedbackThreadList(BaseModel):
    items: list[dict[str, Any]]
    unread: int
    total: int = 0
    page: int = 1
    page_size: int = DEFAULT_PAGE_SIZE


class FeedbackCreateResult(BaseModel):
    thread_id: str
    message_id: str


@router.get("")
def list_my_feedback(
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=DEFAULT_PAGE_SIZE, ge=1, le=MAX_PAGE_SIZE),
    auth: AuthenticatedUser = Depends(deps.get_current_auth),
) -> FeedbackThreadList:
    store = _store()
    limit, offset = _paging(page, page_size)
    items = [
        thread.view()
        for thread in store.list_user_threads(auth.user_id, limit=limit, offset=offset)
    ]
    return FeedbackThreadList(
        items=items,
        unread=store.unread_for_user(auth.user_id),
        total=store.count_user_threads(auth.user_id),
        page=page,
        page_size=page_size,
    )


@router.get("/{thread_id}")
def read_my_feedback(
    thread_id: str,
    auth: AuthenticatedUser = Depends(deps.get_current_auth),
) -> dict[str, Any]:
    store = _store()
    try:
        thread = store.get_thread_for_user(thread_id, auth.user_id)
    except FeedbackError as error:
        raise _guard(error) from error
    store.mark_read_for_user(auth.user_id, thread.id)
    return _thread_view(store, thread, include_messages=True)


@router.post("")
async def create_feedback(
    request: Request,
    background: BackgroundTasks,
    body: str = Form(default=""),
    # 出问题的页面地址，选填。写成 Form 而不是 JSON：一次提交就是"文字 + 图片 + 地址"，
    # 不该为了让一个可选字段进来而拆成两种请求体。
    page_url: str = Form(default=""),
    kind: Literal["error", "experience", "feature", "other"] | None = Form(default=None),
    session_id: str | None = Form(default=None, max_length=200),
    files: list[UploadFile] = File(default=[]),
    auth: AuthenticatedUser = Depends(deps.get_current_auth),
) -> FeedbackCreateResult:
    store = _store()
    name = _display_name(auth)
    if session_id:
        if credential_purpose(request, auth, interactive="owner") != "owner":
            raise HTTPException(403, "请登录后附带对话")
        session = await asyncio.to_thread(deps.get_engine().session_manager.index.get, session_id)
        if session is None or session.user_id != auth.user_id:
            raise HTTPException(404, "找不到可附带的对话")
    try:
        thread = await asyncio.to_thread(
            store.create_thread,
            user_id=auth.user_id,
            user_name=name,
            body=body,
            images=_gather_images(files),
            page_url=page_url,
            kind=kind,
            session_id=session_id or None,
        )
    except FeedbackError as error:
        raise _guard(error) from error
    message = (await asyncio.to_thread(store.list_messages, thread.id))[0]
    background.add_task(
        feedback_webhook.deliver_in_background,
        store,
        thread,
        message,
        event_type="feedback.created",
        # 反馈页和图片都要登录：接收方用自己的浏览器打开，链接里不带凭据。
        with_links=True,
    )
    return FeedbackCreateResult(thread_id=thread.id, message_id=message.id)


@router.post("/{thread_id}/messages")
async def reply_my_feedback(
    thread_id: str,
    background: BackgroundTasks,
    body: str = Form(default=""),
    files: list[UploadFile] = File(default=[]),
    auth: AuthenticatedUser = Depends(deps.get_current_auth),
) -> dict[str, Any]:
    store = _store()
    try:
        thread = await asyncio.to_thread(
            store.get_thread_for_user, thread_id, auth.user_id
        )
        message = await asyncio.to_thread(
            store.append_message,
            thread.id,
            author_id=auth.user_id,
            author_name=_display_name(auth),
            author_role="user",
            body=body,
            images=_gather_images(files),
        )
    except FeedbackError as error:
        raise _guard(error) from error
    background.add_task(
        feedback_webhook.deliver_in_background,
        store,
        thread,
        message,
        event_type="feedback.reply",
        with_links=True,
    )
    return message.view()


@router.get("/{thread_id}/attachments/{attachment_id}")
def read_my_attachment(
    thread_id: str,
    attachment_id: str,
    auth: AuthenticatedUser = Depends(deps.get_current_auth),
) -> FileResponse:
    store = _store()
    try:
        store.get_thread_for_user(thread_id, auth.user_id)
        attachment, path = store.get_attachment(thread_id, attachment_id)
    except FeedbackError as error:
        raise _guard(error) from error
    # 图片在反馈页里内联显示，所以这里给真实 mime，与"附件下载"的 octet-stream 不同。
    return FileResponse(
        path,
        media_type=attachment.mime,
        headers={"Content-Disposition": "inline", "X-Content-Type-Options": "nosniff"},
    )


# ------------------------------------------------------------------- 管理员侧


class AdminThreadList(BaseModel):
    items: list[dict[str, Any]]
    kind_counts: dict[str, int]
    unread: int
    total: int = 0
    page: int = 1
    page_size: int = DEFAULT_PAGE_SIZE


class FeedbackReplyInput(BaseModel):
    body: str = Field(default="", max_length=MAX_BODY_CHARS)


class FeedbackWebhookView(BaseModel):
    id: str
    label: str
    url: str
    enabled: bool
    created_at: str
    updated_at: str
    last_sent_at: str | None
    last_error: str | None


class FeedbackWebhookList(BaseModel):
    items: list[FeedbackWebhookView]


class FeedbackWebhookCreate(BaseModel):
    label: str = Field(default="", max_length=80)
    url: str = Field(min_length=1, max_length=2_000)


class FeedbackWebhookUpdate(BaseModel):
    label: str | None = Field(default=None, max_length=80)
    url: str | None = Field(default=None, max_length=2_000)
    enabled: bool | None = None


@admin_router.get("")
def list_all_feedback(
    status: str | None = Query(default=None),
    kind: Literal["error", "experience", "feature", "other"] | None = Query(default=None),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=DEFAULT_PAGE_SIZE, ge=1, le=MAX_PAGE_SIZE),
    auth: AuthenticatedUser = Depends(_require_admin),
) -> AdminThreadList:
    del auth
    store = _store()
    limit, offset = _paging(page, page_size)
    return AdminThreadList(
        items=[
            thread.view()
            for thread in store.list_threads(status=status, kind=kind, limit=limit, offset=offset)
        ],
        unread=store.unread_for_admin(),
        total=store.count_threads(status=status, kind=kind),
        kind_counts=store.count_threads_by_kind(status=status),
        page=page,
        page_size=page_size,
    )


@admin_router.get("/{thread_id}")
def read_feedback(
    thread_id: str,
    auth: AuthenticatedUser = Depends(_require_admin),
) -> dict[str, Any]:
    del auth
    store = _store()
    try:
        thread = store.get_thread_for_admin(thread_id)
    except FeedbackError as error:
        raise _guard(error) from error
    store.mark_read_for_admin(thread.id)
    return _thread_view(store, thread, include_messages=True)


@admin_router.get("/{thread_id}/attachments/{attachment_id}")
def read_attachment(
    thread_id: str,
    attachment_id: str,
    auth: AuthenticatedUser = Depends(_require_admin),
) -> FileResponse:
    del auth
    store = _store()
    try:
        attachment, path = store.get_attachment(thread_id, attachment_id)
    except FeedbackError as error:
        raise _guard(error) from error
    return FileResponse(
        path,
        media_type=attachment.mime,
        headers={"Content-Disposition": "inline", "X-Content-Type-Options": "nosniff"},
    )


@admin_router.post("/{thread_id}/messages")
async def reply_feedback(
    thread_id: str,
    payload: FeedbackReplyInput,
    background: BackgroundTasks,
    auth: AuthenticatedUser = Depends(_require_admin),
) -> dict[str, Any]:
    store = _store()
    try:
        thread = await asyncio.to_thread(store.get_thread_for_admin, thread_id)
        message = await asyncio.to_thread(
            store.append_message,
            thread.id,
            author_id=auth.user_id,
            author_name=_display_name(auth),
            author_role="admin",
            body=payload.body,
            images=[],
        )
    except FeedbackError as error:
        raise _guard(error) from error
    background.add_task(
        feedback_webhook.deliver_in_background,
        store,
        thread,
        message,
        event_type="feedback.reply",
        with_links=True,
    )
    return message.view()


class FeedbackStatusInput(BaseModel):
    status: str = Field(pattern="^(open|closed)$")


@admin_router.post("/{thread_id}/status")
def set_feedback_status(
    thread_id: str,
    payload: FeedbackStatusInput,
    auth: AuthenticatedUser = Depends(_require_admin),
) -> dict[str, Any]:
    del auth
    store = _store()
    try:
        return store.set_status(thread_id, payload.status).view()
    except FeedbackError as error:
        raise _guard(error) from error


@admin_router.get("/webhooks/all")
def list_webhooks(
    auth: AuthenticatedUser = Depends(_require_admin),
) -> FeedbackWebhookList:
    del auth
    return FeedbackWebhookList(
        items=[
            FeedbackWebhookView.model_validate(item.view())
            for item in _store().list_webhooks()
        ]
    )


@admin_router.post("/webhooks/all")
def add_webhook(
    payload: FeedbackWebhookCreate,
    auth: AuthenticatedUser = Depends(_require_admin),
) -> FeedbackWebhookView:
    del auth
    try:
        created = _store().add_webhook(label=payload.label, url=payload.url)
    except FeedbackError as error:
        raise _guard(error) from error
    return FeedbackWebhookView.model_validate(created.view())


@admin_router.patch("/webhooks/{webhook_id}")
def update_webhook(
    webhook_id: str,
    payload: FeedbackWebhookUpdate,
    auth: AuthenticatedUser = Depends(_require_admin),
) -> FeedbackWebhookView:
    del auth
    try:
        updated = _store().update_webhook(
            webhook_id, label=payload.label, url=payload.url, enabled=payload.enabled
        )
    except FeedbackError as error:
        raise _guard(error) from error
    return FeedbackWebhookView.model_validate(updated.view())


@admin_router.delete("/webhooks/{webhook_id}")
def delete_webhook(
    webhook_id: str,
    auth: AuthenticatedUser = Depends(_require_admin),
) -> dict[str, bool]:
    del auth
    try:
        _store().delete_webhook(webhook_id)
    except FeedbackError as error:
        raise _guard(error) from error
    return {"ok": True}
