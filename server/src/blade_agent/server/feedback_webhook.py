"""把反馈事件推送到管理员配置的接收方（PA 的推送地址）。

PA 的 ``POST /api/push/{token}`` 以 ``source`` + ``message_id`` 去重，所以每条
反馈消息用**自己的消息 id** 当 ``message_id``：重试、重复通知都不会在 PA 里变成
两条。这里不重试，也不阻塞用户请求——投递失败只把错误写回 webhook 记录，
管理员在配置页能看到。

固定用后台任务发送，不放进请求链路：反馈提交必须立刻返回，不能因为一个配错的
地址让用户等超时。
"""

from __future__ import annotations

import asyncio
import logging
import os
from datetime import datetime, timezone

import httpx

from blade_agent.host.service_endpoints import public_service_url

from . import feedback_share
from .feedback_store import (
    FeedbackMessage,
    FeedbackStore,
    FeedbackThread,
    FeedbackWebhook,
)

logger = logging.getLogger(__name__)

SOURCE = "blade-feedback"
TIMEOUT_SECONDS = 5.0
ROLE_LABELS = {"user": "用户", "admin": "管理员"}

# 接收方是**管理员**：推送地址由管理员在运营中心配置，消息也发给管理员。所以链接必须
# 指向管理端（``/admin?tab=feedback&thread=`` 与 ``/api/admin/feedback/...``）——用用户侧
# 地址会因为"这条反馈不属于当前账号"直接 404，管理员点了等于白点。
#
# 图片链接同样要求登录态。浏览器 cookie 能过；只用 bearer token 的场合打不开，这一点
# 在正文里写清楚，不靠"把 token 拼进 URL"兜底：那会把登录凭据写进对方的浏览器历史和
# 转发记录。
#
# 站点根地址的顺序和 `deps.compose_blade_cli_env` 保持一致，都是"浏览器能不能打开
# 这个地址"的判定，不要只依赖本机回环。
DEFAULT_LOOPBACK_API_URL = "http://127.0.0.1:8020"


def _share_key() -> bytes:
    from .service_auth import _load_or_create_key

    return _load_or_create_key()


def site_base_url() -> str:
    """反馈链接的站点根。沙盒和 BA 常常不同机，不能用 127.0.0.1 硬编码。

    会读 ``endpoints.json``，是**阻塞 IO**：不要在异步路径里反复调用它，一条通知
    有几张图就会读几次文件。``build_payload`` 只解析一次再复用。
    """
    base = os.environ.get("BLADE_PUBLIC_API_URL", "").strip()
    if not base:
        base = public_service_url("agent") or ""
    if not base:
        base = DEFAULT_LOOPBACK_API_URL
    return base.rstrip("/")


def thread_url(thread_id: str, *, base: str | None = None) -> str:
    """一条反馈在运营中心里的链接。

    前端路由是 ``/admin?tab=feedback&thread=<id>``：直接落到管理员看这条反馈的页面。
    链接里不带凭据，权限由管理端页面自己判定。
    """
    root = site_base_url() if base is None else base
    return f"{root}/admin?tab=feedback&thread={thread_id}"


def image_url(
    thread_id: str,
    attachment_id: str,
    *,
    base: str | None = None,
    key: bytes | None = None,
) -> str:
    """一张反馈图片的直链，用分享凭据换来的可读地址（#4588）。

    这里不能给管理端接口地址：接收方除了管理员，还有沙盒里的智能体和外部 IM，
    它们没有 cookie，带着账号接口的链接必然 401。分享凭据自证"能读这一张图"，
    不需要也不携带任何账号身份。
    """
    root = site_base_url() if base is None else base
    credential = feedback_share.issue(
        thread_id, attachment_id, key=key if key is not None else _share_key()
    )
    return f"{root}/api/feedback/share/{credential}"


def build_payload(
    thread: FeedbackThread,
    message: FeedbackMessage,
    *,
    event_type: str,
    with_links: bool = False,
    base_url: str | None = None,
    key_bytes: bytes | None = None,
) -> dict[str, object]:
    """拼成 PA ``/api/push/{token}`` 认可的单一事件。

    正文是给人看的完整上下文：接收方不用反查平台就能知道谁报了什么、在第几条反馈、
    是不是回复。图片不传字节——PA 的事件投影有大小预算——只给可点链接。
    """
    speaker = message.author_name or "用户"
    content_lines = [
        f"【问题反馈】{thread.title}",
        f"来自：{speaker}（{ROLE_LABELS.get(message.author_role, message.author_role)}）",
        f"反馈编号：{thread.id}",
    ]
    if thread.page_url:
        # 用户填的问题页面：管理员收到通知就能直接去那个页面复现，不用先问用户。
        content_lines.append(f"问题页面：{thread.page_url}")
    if message.body:
        content_lines.append("")
        content_lines.append(message.body)
    if message.attachments:
        content_lines.append("")
        if with_links:
            count = len(message.attachments)
            content_lines.append(f"图片 {count} 张：")
            root = base_url if base_url is not None else ""
            key = key_bytes if key_bytes is not None else _share_key()
            content_lines.extend(
                image_url(thread.id, attachment.id, base=root, key=key)
                for attachment in message.attachments
            )
        else:
            # 没附直链时至少说清楚图片在哪看，不能只说"有 N 张"却不给去处。
            content_lines.append(
                f"附 {len(message.attachments)} 张图片，可在问题反馈页查看。"
            )
    occurred = message.created_at
    try:
        occurred_ms = int(datetime.fromisoformat(occurred).timestamp() * 1000)
    except ValueError:
        occurred_ms = int(datetime.now(timezone.utc).timestamp() * 1000)
    if with_links:
        # 站点根要在 async 回调外就定好：site_base_url() 会读 endpoints.json。
        # 这里由 deliver() 预先解析并传入，避免每张图都同步读一次文件。
        base = base_url if base_url is not None else ""
        content_lines.append("")
        content_lines.append(f"反馈详情：{thread_url(thread.id, base=base)}")
        # 图片是分享凭据（任何人可读），反馈页仍要登录，所以提示只针对详情链接。
        content_lines.append(
            "（图片链接可直接打开；反馈详情需要在已登录的浏览器中打开）"
        )
    return {
        "source": SOURCE,
        "message_id": message.id,
        "thread_id": thread.id,
        "platform": "blade",
        "chat_id": f"feedback:{thread.id}",
        "chat_type": "p2p",
        "sender_id": message.author_id,
        "sender_name": speaker,
        "content": "\n".join(content_lines),
        "type": event_type,
        "origin": "live",
        "occurred_at_ms": occurred_ms,
        "observed_at_ms": int(datetime.now(timezone.utc).timestamp() * 1000),
    }


async def deliver(
    store: FeedbackStore,
    thread: FeedbackThread,
    message: FeedbackMessage,
    *,
    event_type: str,
    with_links: bool = False,
) -> None:
    """向所有启用的 webhook 投递同一事件。任何一个失败都不影响其它接收方。"""
    # 同步 SQLAlchemy 和 HTTP 都不该直接跑在事件循环上：SQLite 遇到锁会等满
    # busy_timeout，PostgreSQL 会卡在驱动 IO，这期间整个 worker 都停住。
    endpoints = await asyncio.to_thread(store.enabled_webhooks)
    if not endpoints:
        return
    # site_base_url() 读 endpoints.json 是阻塞的；一条带 N 张图的通知会读 N+1 次。
    # 在线程里解析一次，再交给 build_payload 复用。
    base_url = await asyncio.to_thread(site_base_url) if with_links else None
    # 读部署密钥也可能落到磁盘，同样放线程里，只读一次。
    key_bytes = await asyncio.to_thread(_share_key) if with_links else None
    payload = build_payload(
        thread,
        message,
        event_type=event_type,
        with_links=with_links,
        base_url=base_url,
        key_bytes=key_bytes,
    )
    async with httpx.AsyncClient(timeout=TIMEOUT_SECONDS) as client:
        await asyncio.gather(
            *(_post(client, store, endpoint, payload) for endpoint in endpoints),
            return_exceptions=True,
        )


async def _post(
    client: httpx.AsyncClient,
    store: FeedbackStore,
    endpoint: FeedbackWebhook,
    payload: dict[str, object],
) -> None:
    try:
        response = await client.post(endpoint.url, json=payload)
    except httpx.HTTPError as exc:
        await _record(store, endpoint, error=f"连接失败：{type(exc).__name__}")
        return
    if 200 <= response.status_code < 300:
        await _record(store, endpoint, sent_at=datetime.now(timezone.utc).isoformat())
        return
    await _record(
        store,
        endpoint,
        error=f"接收方返回 {response.status_code}：{response.text[:200]}",
    )


async def deliver_in_background(
    store: FeedbackStore,
    thread: FeedbackThread,
    message: FeedbackMessage,
    *,
    event_type: str,
    with_links: bool = False,
) -> None:
    """投递失败只记日志，不影响已经完成的反馈写入。"""
    try:
        await deliver(
            store, thread, message, event_type=event_type, with_links=with_links
        )
    except Exception:  # noqa: BLE001 - 投递是尽力而为，不能把异常抛回请求
        logger.warning("feedback webhook delivery failed", exc_info=True)


async def _record(
    store: FeedbackStore,
    endpoint: FeedbackWebhook,
    *,
    sent_at: str | None = None,
    error: str | None = None,
) -> None:
    try:
        await asyncio.to_thread(
            store.record_webhook_result, endpoint.id, sent_at=sent_at, error=error
        )
    except Exception:  # noqa: BLE001 - 记录失败不影响投递结果本身
        logger.warning("feedback webhook result recording failed", exc_info=True)
