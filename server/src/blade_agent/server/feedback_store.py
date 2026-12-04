"""用户反馈的数据层：线程、消息、图片、webhook 接收方。

反馈是**平台客服记录**，不是智能体会话：它不建 session、不进沙盒、不走 runner，
也不出现在任何会话列表里。这样客服往来不会污染用户的对话时间线，也不会因为
用户重置助手而丢失。

权限只有两条：线程所有者本人，以及 ``auth.resolve_admin`` 判定的管理员。
管理员之间共享同一个 visibility（都能看到并回复所有线程），因为管理员本来就
是同一个平台角色，反馈不需要按管理员再分一次权。
"""

from __future__ import annotations

import os
import shutil
import tempfile
import uuid
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import BinaryIO, TypedDict
from urllib.parse import SplitResult, urlsplit

import sqlalchemy as sa
from sqlalchemy.orm import Session

from . import db
from .db_models import (
    FeedbackAttachmentRow,
    FeedbackMessageRow,
    FeedbackThreadRow,
    FeedbackWebhookRow,
)

MAX_BODY_CHARS = 8_000
MAX_TITLE_CHARS = 120
MAX_PAGE_URL_CHARS = 2_048
MAX_IMAGE_BYTES = 10 * 1024 * 1024
MAX_IMAGES_PER_MESSAGE = 5
ALLOWED_IMAGE_MIMES = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/gif": ".gif",
    "image/webp": ".webp",
}
THREAD_STATUSES = ("open", "closed")
FEEDBACK_KINDS = ("error", "experience", "feature", "other")


class FeedbackError(RuntimeError):
    """可以直接展示给用户的反馈错误。"""

    def __init__(self, message: str, *, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


class FeedbackTooLarge(FeedbackError):
    pass


class _SavedImage(TypedDict):
    id: str
    filename: str
    mime: str
    size: int
    storage_key: str


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _new_id() -> str:
    return uuid.uuid4().hex


@dataclass(frozen=True, slots=True)
class FeedbackAttachment:
    id: str
    filename: str
    mime: str
    size: int

    def view(self) -> dict[str, object]:
        return asdict(self)


@dataclass(frozen=True, slots=True)
class FeedbackMessage:
    id: str
    thread_id: str
    author_id: str
    author_name: str
    author_role: str
    body: str
    created_at: str
    attachments: tuple[FeedbackAttachment, ...] = ()

    def view(self) -> dict[str, object]:
        return {
            "id": self.id,
            "thread_id": self.thread_id,
            "author_id": self.author_id,
            "author_name": self.author_name,
            "author_role": self.author_role,
            "body": self.body,
            "created_at": self.created_at,
            "attachments": [item.view() for item in self.attachments],
        }


@dataclass(frozen=True, slots=True)
class FeedbackThread:
    id: str
    user_id: str
    user_name: str
    title: str
    status: str
    message_count: int
    unread_for_user: int
    unread_for_admin: int
    created_at: str
    last_message_at: str
    updated_at: str
    #: 问题页面的地址（选填）。没填时是空串，前端据此决定要不要显示这一行。
    page_url: str = ""
    kind: str | None = None
    session_id: str | None = None

    def view(self) -> dict[str, object]:
        return asdict(self)


@dataclass(frozen=True, slots=True)
class FeedbackWebhook:
    id: str
    label: str
    url: str
    enabled: bool
    created_at: str
    updated_at: str
    last_sent_at: str | None
    last_error: str | None

    def view(self) -> dict[str, object]:
        return asdict(self)


def thread_title(text: str) -> str:
    """首行当标题。空内容（只发了图片）用占位，绝不留空标题。"""
    first = next((line.strip() for line in text.splitlines() if line.strip()), "")
    if not first:
        return "图片反馈"
    return first[:MAX_TITLE_CHARS]


def validate_body(text: str) -> str:
    body = text.strip()
    if len(body) > MAX_BODY_CHARS:
        raise FeedbackError(f"反馈内容最多 {MAX_BODY_CHARS} 个字符")
    if "\x00" in body:
        raise FeedbackError("反馈内容包含无法保存的字符")
    return body


_HEX_DIGITS = set("0123456789abcdefABCDEF")


def _has_valid_percent_encoding(text: str) -> bool:
    """文本里的每个 ``%`` 后面都跟着两位十六进制（浏览器对域名就是这么判的）。"""
    index = 0
    while True:
        index = text.find("%", index)
        if index < 0:
            return True
        chunk = text[index + 1 : index + 3]
        if len(chunk) < 2 or any(ch not in _HEX_DIGITS for ch in chunk):
            return False
        index += 3


def _host_is_usable(parsed: SplitResult) -> bool:
    """地址里是否有一个浏览器认得出来的域名。

    ``https://@``、``https://:80`` 这类地址 ``netloc`` 非空但 ``hostname`` 为空；
    ``https://%zz`` 的域名百分号编码不合法。浏览器 ``new URL()`` 对这几种都直接
    抛错，前端只能把它们渲染成不可点文本，所以在服务端提前挡掉。
    """
    host = parsed.hostname
    return bool(host) and _has_valid_percent_encoding(host)


def validate_page_url(raw: str) -> str:
    """问题页面地址（选填）。

    只收 http/https：这个值会变成反馈详情里的可点链接和推送正文，``javascript:``
    之类的伪协议必须在入库前挡掉，而不是指望每个展示方都记得过滤。
    """
    url = (raw or "").strip()
    if not url:
        return ""
    if len(url) > MAX_PAGE_URL_CHARS:
        raise FeedbackError(f"页面地址最多 {MAX_PAGE_URL_CHARS} 个字符")
    if "\x00" in url or any(ch.isspace() for ch in url):
        raise FeedbackError("页面地址不能包含空格")
    try:
        parsed = urlsplit(url)
        # 访问 .port 会顺带校验端口：https://example.com:bad 这类地址在这里抛
        # ValueError，而不是被当成"有 netloc 就合法"存进库、最后前端渲染成不可点文本。
        port_ok = parsed.port is None or 0 < parsed.port <= 65535
    except ValueError as exc:
        raise FeedbackError("页面地址格式不正确") from exc
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        raise FeedbackError("页面地址需要以 http:// 或 https:// 开头")
    if not port_ok:
        raise FeedbackError("页面地址的端口不正确")
    if not _host_is_usable(parsed):
        raise FeedbackError("页面地址缺少有效的域名")
    return url


def image_suffix(mime: str) -> str:
    suffix = ALLOWED_IMAGE_MIMES.get(mime)
    if suffix is None:
        raise FeedbackError("只能上传 JPG、PNG、GIF 或 WEBP 图片")
    return suffix


class FeedbackStore:
    def __init__(self, db_path: Path, media_root: Path) -> None:
        self._sessionmaker = db.get_sessionmaker(db_path)
        self._media_root = Path(media_root)

    # ---------------------------------------------------------------- threads

    def create_thread(
        self,
        *,
        user_id: str,
        user_name: str,
        body: str,
        images: list[tuple[str, str, BinaryIO]],
        page_url: str = "",
        kind: str | None = None,
        session_id: str | None = None,
    ) -> FeedbackThread:
        """新开一条反馈。

        ``images`` 是 ``(filename, mime, stream)``。先落盘再写库；任何一步失败都
        把已经写下的文件删掉，不留下无人引用的孤儿图片。
        """
        text = validate_body(body)
        url = validate_page_url(page_url)
        if kind is not None and kind not in FEEDBACK_KINDS:
            raise FeedbackError("反馈类型不正确")
        if not text and not images:
            raise FeedbackError("请填写问题，或至少上传一张图片")
        if len(images) > MAX_IMAGES_PER_MESSAGE:
            raise FeedbackError(f"每条反馈最多 {MAX_IMAGES_PER_MESSAGE} 张图片")
        thread_id = _new_id()
        at = _now()
        try:
            saved = self._write_images(thread_id, images)
        except BaseException:
            self._remove_thread_dir(thread_id)
            raise
        try:
            with self._sessionmaker() as s:
                s.add(
                    FeedbackThreadRow(
                        id=thread_id,
                        user_id=user_id,
                        user_name=user_name,
                        title=thread_title(text),
                        status="open",
                        message_count=1,
                        unread_for_user=0,
                        unread_for_admin=1,
                        created_at=at,
                        last_message_at=at,
                        updated_at=at,
                        page_url=url or None,
                        kind=kind,
                        session_id=session_id,
                        session_cutoff_at=at if session_id else None,
                    )
                )
                # 线程行必须先落库：消息和图片都对它挂外键。
                s.flush()
                message = FeedbackMessageRow(
                    id=_new_id(),
                    thread_id=thread_id,
                    author_id=user_id,
                    author_name=user_name,
                    author_role="user",
                    body=text,
                    created_at=at,
                )
                s.add(message)
                s.flush()
                for item in saved:
                    s.add(
                        FeedbackAttachmentRow(
                            id=item["id"],
                            thread_id=thread_id,
                            message_id=message.id,
                            filename=item["filename"],
                            mime=item["mime"],
                            size=item["size"],
                            storage_key=item["storage_key"],
                            created_at=at,
                        )
                    )
                s.commit()
        except BaseException:
            self._remove_thread_dir(thread_id)
            raise
        return self.get_thread(thread_id)  # type: ignore[return-value]

    def get_thread(self, thread_id: str) -> FeedbackThread | None:
        with self._sessionmaker() as s:
            row = s.get(FeedbackThreadRow, thread_id)
            return None if row is None else self._thread_view(row)

    def get_thread_for_user(self, thread_id: str, user_id: str) -> FeedbackThread:
        thread = self.get_thread(thread_id)
        if thread is None or thread.user_id != user_id:
            raise FeedbackError("找不到这条反馈", status=404)
        return thread

    def get_thread_for_admin(self, thread_id: str) -> FeedbackThread:
        thread = self.get_thread(thread_id)
        if thread is None:
            raise FeedbackError("找不到这条反馈", status=404)
        return thread

    def list_threads(
        self,
        *,
        status: str | None = None,
        kind: str | None = None,
        limit: int = 200,
        offset: int = 0,
    ) -> list[FeedbackThread]:
        with self._sessionmaker() as s:
            stmt = self._ordered_threads().limit(limit).offset(offset)
            if status in THREAD_STATUSES:
                stmt = stmt.where(FeedbackThreadRow.status == status)
            if kind is not None:
                stmt = stmt.where(FeedbackThreadRow.kind == kind)
            return [self._thread_view(row) for row in s.execute(stmt).scalars()]

    def count_threads(self, *, status: str | None = None, kind: str | None = None) -> int:
        with self._sessionmaker() as s:
            stmt = sa.select(sa.func.count()).select_from(FeedbackThreadRow)
            if status in THREAD_STATUSES:
                stmt = stmt.where(FeedbackThreadRow.status == status)
            if kind is not None:
                stmt = stmt.where(FeedbackThreadRow.kind == kind)
            return int(s.execute(stmt).scalar_one())

    def count_threads_by_kind(self, *, status: str | None = None) -> dict[str, int]:
        with self._sessionmaker() as s:
            stmt = sa.select(FeedbackThreadRow.kind, sa.func.count()).group_by(
                FeedbackThreadRow.kind
            )
            if status in THREAD_STATUSES:
                stmt = stmt.where(FeedbackThreadRow.status == status)
            return {
                kind: int(count)
                for kind, count in s.execute(stmt)
                if kind in FEEDBACK_KINDS
            }

    def list_user_threads(
        self,
        user_id: str,
        *,
        limit: int = 200,
        offset: int = 0,
    ) -> list[FeedbackThread]:
        with self._sessionmaker() as s:
            stmt = (
                self._ordered_threads()
                .where(FeedbackThreadRow.user_id == user_id)
                .limit(limit)
                .offset(offset)
            )
            return [self._thread_view(row) for row in s.execute(stmt).scalars()]

    def count_user_threads(self, user_id: str) -> int:
        with self._sessionmaker() as s:
            return int(
                s.execute(
                    sa.select(sa.func.count())
                    .select_from(FeedbackThreadRow)
                    .where(FeedbackThreadRow.user_id == user_id)
                ).scalar_one()
            )

    @staticmethod
    def _ordered_threads():
        """最新的在前；同一时刻的多条按 id 排，翻页时顺序才稳定。

        只按 ``last_message_at`` 排序时，两条时间相同的线程在相邻两页之间的相对
        顺序由数据库决定，翻页会出现重复或漏掉。
        """
        return sa.select(FeedbackThreadRow).order_by(
            FeedbackThreadRow.last_message_at.desc(), FeedbackThreadRow.id.desc()
        )

    def unread_for_user(self, user_id: str) -> int:
        with self._sessionmaker() as s:
            total = s.execute(
                sa.select(
                    sa.func.coalesce(sa.func.sum(FeedbackThreadRow.unread_for_user), 0)
                ).where(FeedbackThreadRow.user_id == user_id)
            ).scalar_one()
            return int(total or 0)

    def unread_for_admin(self) -> int:
        with self._sessionmaker() as s:
            total = s.execute(
                sa.select(
                    sa.func.coalesce(sa.func.sum(FeedbackThreadRow.unread_for_admin), 0)
                )
            ).scalar_one()
            return int(total or 0)

    def mark_read_for_user(self, user_id: str, thread_id: str | None = None) -> None:
        with self._sessionmaker() as s:
            stmt = sa.update(FeedbackThreadRow).where(
                FeedbackThreadRow.user_id == user_id,
                FeedbackThreadRow.unread_for_user > 0,
            )
            if thread_id is not None:
                stmt = stmt.where(FeedbackThreadRow.id == thread_id)
            s.execute(stmt.values(unread_for_user=0))
            s.commit()

    def mark_read_for_admin(self, thread_id: str | None = None) -> None:
        with self._sessionmaker() as s:
            stmt = sa.update(FeedbackThreadRow).where(
                FeedbackThreadRow.unread_for_admin > 0
            )
            if thread_id is not None:
                stmt = stmt.where(FeedbackThreadRow.id == thread_id)
            s.execute(stmt.values(unread_for_admin=0))
            s.commit()

    def set_status(self, thread_id: str, status: str) -> FeedbackThread:
        if status not in THREAD_STATUSES:
            raise FeedbackError("反馈状态不正确")
        self.get_thread_for_admin(thread_id)
        with self._sessionmaker() as s:
            s.execute(
                sa.update(FeedbackThreadRow)
                .where(FeedbackThreadRow.id == thread_id)
                .values(status=status, updated_at=_now())
            )
            s.commit()
        return self.get_thread_for_admin(thread_id)

    # --------------------------------------------------------------- messages

    def list_messages(self, thread_id: str) -> list[FeedbackMessage]:
        with self._sessionmaker() as s:
            rows = list(
                s.execute(
                    sa.select(FeedbackMessageRow)
                    .where(FeedbackMessageRow.thread_id == thread_id)
                    .order_by(FeedbackMessageRow.created_at, FeedbackMessageRow.id)
                ).scalars()
            )
            attachments = self._attachments_by_message(s, [row.id for row in rows])
        return [
            FeedbackMessage(
                id=row.id,
                thread_id=row.thread_id,
                author_id=row.author_id,
                author_name=row.author_name or "",
                author_role=row.author_role,
                body=row.body or "",
                created_at=row.created_at,
                attachments=tuple(attachments.get(row.id, ())),
            )
            for row in rows
        ]

    def append_message(
        self,
        thread_id: str,
        *,
        author_id: str,
        author_name: str,
        author_role: str,
        body: str,
        images: list[tuple[str, str, BinaryIO]],
    ) -> FeedbackMessage:
        if author_role not in ("user", "admin"):
            raise FeedbackError("消息来源不正确")
        text = validate_body(body)
        if not text and not images:
            raise FeedbackError("请填写内容，或至少上传一张图片")
        if len(images) > MAX_IMAGES_PER_MESSAGE:
            raise FeedbackError(f"每条反馈最多 {MAX_IMAGES_PER_MESSAGE} 张图片")
        thread = self.get_thread_for_admin(thread_id)
        if thread.status == "closed":
            raise FeedbackError("这条反馈已关闭，不能继续回复")
        at = _now()
        message_id = _new_id()
        saved = self._write_images(thread_id, images)
        try:
            with self._sessionmaker() as s:
                s.add(
                    FeedbackMessageRow(
                        id=message_id,
                        thread_id=thread_id,
                        author_id=author_id,
                        author_name=author_name,
                        author_role=author_role,
                        body=text,
                        created_at=at,
                    )
                )
                s.flush()
                for item in saved:
                    s.add(
                        FeedbackAttachmentRow(
                            id=item["id"],
                            thread_id=thread_id,
                            message_id=message_id,
                            filename=item["filename"],
                            mime=item["mime"],
                            size=item["size"],
                            storage_key=item["storage_key"],
                            created_at=at,
                        )
                    )
                # 用户发言只增加管理员的未读；管理员回复才是用户要看的。
                values: dict[str, object] = {
                    "message_count": FeedbackThreadRow.message_count + 1,
                    "last_message_at": at,
                    "updated_at": at,
                }
                if author_role == "admin":
                    s.execute(
                        sa.update(FeedbackThreadRow)
                        .where(FeedbackThreadRow.id == thread_id)
                        .values(
                            **values,
                            unread_for_user=FeedbackThreadRow.unread_for_user + 1,
                        )
                    )
                else:
                    s.execute(
                        sa.update(FeedbackThreadRow)
                        .where(FeedbackThreadRow.id == thread_id)
                        .values(
                            **values,
                            unread_for_admin=FeedbackThreadRow.unread_for_admin + 1,
                        )
                    )
                s.commit()
        except BaseException:
            for item in saved:
                self._media_root.joinpath(item["storage_key"]).unlink(missing_ok=True)
            raise
        return next(
            (
                message
                for message in self.list_messages(thread_id)
                if message.id == message_id
            ),
            FeedbackMessage(
                id=message_id,
                thread_id=thread_id,
                author_id=author_id,
                author_name=author_name,
                author_role=author_role,
                body=text,
                created_at=at,
            ),
        )

    # ------------------------------------------------------------ attachments

    def get_attachment(
        self, thread_id: str, attachment_id: str
    ) -> tuple[FeedbackAttachment, Path]:
        with self._sessionmaker() as s:
            row = s.get(FeedbackAttachmentRow, attachment_id)
            if row is None or row.thread_id != thread_id:
                raise FeedbackError("图片不存在", status=404)
            path = self._media_root / row.storage_key
            attachment = FeedbackAttachment(
                id=row.id, filename=row.filename, mime=row.mime, size=row.size
            )
        if not path.is_file():
            raise FeedbackError("图片文件已丢失", status=404)
        return attachment, path

    def _write_images(
        self, thread_id: str, images: list[tuple[str, str, BinaryIO]]
    ) -> list[_SavedImage]:
        """把图片边读边写到线程目录，超过大小立刻中止并清理。

        先收完再检查大小，等于让任何人都能用一次超大上传把磁盘写满。
        """
        saved: list[_SavedImage] = []
        if not images:
            return saved
        directory = self._thread_dir(thread_id)
        directory.mkdir(parents=True, exist_ok=True)
        try:
            for filename, mime, stream in images:
                suffix = image_suffix(mime)
                key = f"{thread_id}/{_new_id()}{suffix}"
                target = self._media_root / key
                fd, partial_name = tempfile.mkstemp(dir=directory, suffix=".part")
                partial = Path(partial_name)
                written = 0
                try:
                    with os.fdopen(fd, "wb") as handle:
                        while True:
                            chunk = stream.read(256 * 1024)
                            if not chunk:
                                break
                            written += len(chunk)
                            if written > MAX_IMAGE_BYTES:
                                raise FeedbackTooLarge(
                                    f"单张图片不能超过 {MAX_IMAGE_BYTES // (1024 * 1024)}MB",
                                    status=413,
                                )
                            handle.write(chunk)
                    partial.replace(target)
                except BaseException:
                    partial.unlink(missing_ok=True)
                    raise
                saved.append(
                    {
                        "id": _new_id(),
                        "filename": (filename or "图片")[:200],
                        "mime": mime,
                        "size": written,
                        "storage_key": key,
                    }
                )
        except BaseException:
            for item in saved:
                self._media_root.joinpath(str(item["storage_key"])).unlink(
                    missing_ok=True
                )
            raise
        return saved

    def _thread_dir(self, thread_id: str) -> Path:
        return self._media_root / thread_id

    def _remove_thread_dir(self, thread_id: str) -> None:
        shutil.rmtree(self._thread_dir(thread_id), ignore_errors=True)

    def _attachments_by_message(
        self, s: Session, message_ids: list[str]
    ) -> dict[str, list[FeedbackAttachment]]:
        if not message_ids:
            return {}
        rows = s.execute(
            sa.select(FeedbackAttachmentRow).where(
                FeedbackAttachmentRow.message_id.in_(message_ids)
            )
        ).scalars()
        grouped: dict[str, list[FeedbackAttachment]] = {}
        for row in rows:
            grouped.setdefault(row.message_id, []).append(
                FeedbackAttachment(
                    id=row.id,
                    filename=row.filename,
                    mime=row.mime,
                    size=row.size,
                )
            )
        return grouped

    @staticmethod
    def _thread_view(row: FeedbackThreadRow) -> FeedbackThread:
        return FeedbackThread(
            id=row.id,
            user_id=row.user_id,
            user_name=row.user_name or "",
            title=row.title,
            status=row.status,
            message_count=int(row.message_count or 0),
            unread_for_user=int(row.unread_for_user or 0),
            unread_for_admin=int(row.unread_for_admin or 0),
            created_at=row.created_at,
            last_message_at=row.last_message_at,
            updated_at=row.updated_at,
            page_url=row.page_url or "",
            kind=row.kind,
            session_id=row.session_id,
        )

    # ---------------------------------------------------------------- webhook

    def list_webhooks(self) -> list[FeedbackWebhook]:
        with self._sessionmaker() as s:
            rows = s.execute(
                sa.select(FeedbackWebhookRow).order_by(FeedbackWebhookRow.created_at)
            ).scalars()
            return [self._webhook_view(row) for row in rows]

    def enabled_webhooks(self) -> list[FeedbackWebhook]:
        return [item for item in self.list_webhooks() if item.enabled]

    def add_webhook(self, *, label: str, url: str) -> FeedbackWebhook:
        endpoint = _validate_webhook_url(url)
        at = _now()
        webhook_id = _new_id()
        with self._sessionmaker() as s:
            s.add(
                FeedbackWebhookRow(
                    id=webhook_id,
                    label=label.strip()[:80],
                    url=endpoint,
                    enabled=True,
                    created_at=at,
                    updated_at=at,
                    last_sent_at=None,
                    last_error=None,
                )
            )
            s.commit()
        return self._get_webhook(webhook_id)

    def update_webhook(
        self,
        webhook_id: str,
        *,
        label: str | None = None,
        url: str | None = None,
        enabled: bool | None = None,
    ) -> FeedbackWebhook:
        current = self._get_webhook(webhook_id)
        values: dict[str, object] = {"updated_at": _now()}
        if label is not None:
            values["label"] = label.strip()[:80]
        if url is not None and url.strip() != current.url:
            values["url"] = _validate_webhook_url(url)
            # 换了地址，旧失败记录对新地址没有意义。
            values["last_error"] = None
        if enabled is not None:
            values["enabled"] = enabled
        with self._sessionmaker() as s:
            s.execute(
                sa.update(FeedbackWebhookRow)
                .where(FeedbackWebhookRow.id == webhook_id)
                .values(**values)
            )
            s.commit()
        return self._get_webhook(webhook_id)

    def delete_webhook(self, webhook_id: str) -> None:
        self._get_webhook(webhook_id)
        with self._sessionmaker() as s:
            s.execute(
                sa.delete(FeedbackWebhookRow).where(FeedbackWebhookRow.id == webhook_id)
            )
            s.commit()

    def record_webhook_result(
        self, webhook_id: str, *, sent_at: str | None, error: str | None
    ) -> None:
        values: dict[str, object] = {"last_error": (error or None) and error[:500]}
        if sent_at is not None:
            values["last_sent_at"] = sent_at
        with self._sessionmaker() as s:
            s.execute(
                sa.update(FeedbackWebhookRow)
                .where(FeedbackWebhookRow.id == webhook_id)
                .values(**values)
            )
            s.commit()

    def _get_webhook(self, webhook_id: str) -> FeedbackWebhook:
        with self._sessionmaker() as s:
            row = s.get(FeedbackWebhookRow, webhook_id)
            if row is None:
                raise FeedbackError("推送地址不存在", status=404)
            return self._webhook_view(row)

    @staticmethod
    def _webhook_view(row: FeedbackWebhookRow) -> FeedbackWebhook:
        return FeedbackWebhook(
            id=row.id,
            label=row.label or "",
            url=row.url,
            enabled=bool(row.enabled),
            created_at=row.created_at,
            updated_at=row.updated_at,
            last_sent_at=row.last_sent_at,
            last_error=row.last_error,
        )


def _validate_webhook_url(raw: str) -> str:
    """只接受 http(s) 地址。

    这是服务端主动外呼的地址，除了协议检查不做内网过滤：部署环境里接收方常常
    就在同一台机器或同一个内网，按回环/私网拒绝会直接让功能不可用。地址只由
    管理员配置，风险边界在"谁能配"而不是"配了什么"。
    """
    url = raw.strip()
    if not url:
        raise FeedbackError("请填写推送地址")
    if len(url) > 2_000:
        raise FeedbackError("推送地址过长")
    if not (url.startswith("http://") or url.startswith("https://")):
        raise FeedbackError("推送地址必须以 http:// 或 https:// 开头")
    if any(ch in url for ch in ("\n", "\r", " ", "\t")):
        raise FeedbackError("推送地址不能包含空白字符")
    return url
