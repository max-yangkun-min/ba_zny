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
from datetime import datetime, timezone

import httpx

from .feedback_store import FeedbackMessage, FeedbackStore, FeedbackThread, FeedbackWebhook

logger = logging.getLogger(__name__)

SOURCE = "blade-feedback"
TIMEOUT_SECONDS = 5.0
ROLE_LABELS = {"user": "用户", "admin": "管理员"}


def build_payload(
    thread: FeedbackThread, message: FeedbackMessage, *, event_type: str
) -> dict[str, object]:
    """拼成 PA ``/api/push/{token}`` 认可的单一事件。

    正文是给人看的完整上下文：接收方不用反查平台就能知道谁报了什么、在第几条反馈、
    是不是回复。图片只给数量，不传字节——PA 的事件投影有大小预算，而且图片本身
    在反馈页里看得见。
    """
    speaker = message.author_name or "用户"
    content_lines = [
        f"【问题反馈】{thread.title}",
        f"来自：{speaker}（{ROLE_LABELS.get(message.author_role, message.author_role)}）",
        f"反馈编号：{thread.id}",
    ]
    if message.body:
        content_lines.append("")
        content_lines.append(message.body)
    if message.attachments:
        content_lines.append("")
        content_lines.append(f"附 {len(message.attachments)} 张图片，可在问题反馈页查看。")
    occurred = message.created_at
    try:
        occurred_ms = int(datetime.fromisoformat(occurred).timestamp() * 1000)
    except ValueError:
        occurred_ms = int(datetime.now(timezone.utc).timestamp() * 1000)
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
) -> None:
    """向所有启用的 webhook 投递同一事件。任何一个失败都不影响其它接收方。"""
    # 同步 SQLAlchemy 和 HTTP 都不该直接跑在事件循环上：SQLite 遇到锁会等满
    # busy_timeout，PostgreSQL 会卡在驱动 IO，这期间整个 worker 都停住。
    endpoints = await asyncio.to_thread(store.enabled_webhooks)
    if not endpoints:
        return
    payload = build_payload(thread, message, event_type=event_type)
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
) -> None:
    """投递失败只记日志，不影响已经完成的反馈写入。"""
    try:
        await deliver(store, thread, message, event_type=event_type)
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
