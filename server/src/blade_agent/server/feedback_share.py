"""反馈附件的一次性读取凭据。

反馈附件只能带着账号身份读：Web 里靠 ``getAuthedUrl()`` 拼 ``?token=``，管理端接口
要求 cookie 或 bearer。沙盒里的智能体、外部消息接收方没有 cookie，拿到链接必然 401，
所以"通知里带图片链接"在真实链路里不成立（#4588）。

这里签发一种**只读、只对一张附件有效、有时效**的凭据：任何持有者都能拿它取图，
但它**永远不能提升为账号身份**——读不到别的附件，也调不了别的接口。

几处刻意的选择：

- 不复用 ``purpose_credentials.open_credential()``：那条路解出的是**原 token**，
  它进 ``auth_setup`` 会被当成账号身份，正是这里要避免的。这里复用同一套
  AESGCM/HKDF 工具和部署密钥，但载荷里只有"能读哪张附件"和过期时间。
- 载荷里不放 user_id：凭据只描述"这一张图"，不描述"谁"。
- 不落库：有效性 = 签名正确 + 未过期 + 存储里这张附件还在（最后一项由读取接口查）。
"""

from __future__ import annotations

import base64
import json
import os
import time
from dataclasses import dataclass
from typing import Callable

from .purpose_credentials import _cipher

#: 与 `ba-purpose-v1.` 刻意分开：解析时必须一眼看出这不是账号凭据。
PREFIX = "ba-share-v1."

#: 通知里给出的分享链接有效期。消息会被往回翻，7 天比"点开即失效"更实用；
#: 过期后接收方从反馈页重新查看，页面走正常登录态。
DEFAULT_TTL_SECONDS = 7 * 24 * 3600

#: 允许注入时钟，测试里不用 sleep。返回 Unix 秒。
Clock = Callable[[], float]


@dataclass(frozen=True, slots=True)
class ShareTarget:
    """凭据指向的附件。只有这两项，没有身份信息。"""

    thread_id: str
    attachment_id: str


def _now(clock: Clock | None = None) -> float:
    return clock() if clock is not None else time.time()


def issue(
    thread_id: str,
    attachment_id: str,
    *,
    key: bytes,
    ttl_seconds: int = DEFAULT_TTL_SECONDS,
    now: float | None = None,
) -> str:
    """签发一张附件的读取凭据。

    ``key`` 由调用方给：这个模块不持有部署状态，也不读文件，方便测试与复用。
    """
    if not thread_id or not attachment_id:
        raise ValueError("thread_id and attachment_id are required")
    if ttl_seconds <= 0:
        raise ValueError("ttl_seconds must be positive")
    expires = int(now if now is not None else time.time()) + int(ttl_seconds)
    raw = json.dumps(
        {"thread": thread_id, "attachment": attachment_id, "exp": expires},
        separators=(",", ":"),
        sort_keys=True,
    ).encode()
    nonce = os.urandom(12)
    sealed = _cipher(key).encrypt(nonce, raw, PREFIX.encode())
    return PREFIX + base64.urlsafe_b64encode(nonce + sealed).decode().rstrip("=")


def resolve(
    credential: str, *, key: bytes, clock: Clock | None = None
) -> ShareTarget | None:
    """解析凭据。任何问题都返回 ``None``，调用方统一按 404 处理。

    不抛异常也不区分原因：读取接口对外只要"能读"和"不能读"两种结果，
    细分错误只会成为探测附件是否存在的信号。
    """
    if not credential or not credential.startswith(PREFIX):
        return None
    try:
        encoded = credential[len(PREFIX) :]
        raw = base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4))
        if len(raw) <= 12:
            return None
        data = json.loads(_cipher(key).decrypt(raw[:12], raw[12:], PREFIX.encode()))
        thread_id = data["thread"]
        attachment_id = data["attachment"]
        expires = int(data["exp"])
    except Exception:  # noqa: BLE001 - 解密/解析失败一律视为无效凭据
        return None
    if not isinstance(thread_id, str) or not isinstance(attachment_id, str):
        return None
    if not thread_id or not attachment_id:
        return None
    if expires <= _now(clock):
        return None
    return ShareTarget(thread_id=thread_id, attachment_id=attachment_id)


def remaining_seconds(
    credential: str, *, key: bytes, clock: Clock | None = None
) -> int:
    """凭据剩余有效期，用于响应里的 ``Cache-Control``。无效凭据返回 0。"""
    if not credential.startswith(PREFIX):
        return 0
    try:
        encoded = credential[len(PREFIX) :]
        raw = base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4))
        data = json.loads(_cipher(key).decrypt(raw[:12], raw[12:], PREFIX.encode()))
        return max(0, int(data["exp"]) - int(_now(clock)))
    except Exception:  # noqa: BLE001 - 同上
        return 0


def is_share_credential(token: str) -> bool:
    return bool(token) and token.startswith(PREFIX)
