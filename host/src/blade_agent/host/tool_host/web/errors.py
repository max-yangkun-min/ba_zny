"""Typed failures for web access.

失败分类决定两件事：要不要换下一条路，以及给智能体看什么。
鉴权和参数错误换一条路也是同样的结果，所以就地失败，
不要让"key 配错了"表现成"网上找不到"。
"""

from __future__ import annotations

from enum import Enum

import httpx


# 两个工具共用这一句：管理员在一次运行中途关掉检索时，工具已经被复制进
# 该次运行的工具表里撤不掉，只能靠这句话让智能体别再调。
WEB_ACCESS_DISABLED_MESSAGE = (
    "联网检索当前不可用：没有配置，或者管理员刚刚关闭了它。"
    "本次对话内不会恢复，不要重复调用；需要外部资料时如实告诉用户。"
)


class FailureKind(str, Enum):
    AUTH = "auth"
    """凭据无效或过期。换 provider 也一样，直接失败。"""

    INVALID_REQUEST = "invalid_request"
    """参数不合法。重试和降级都没有意义。"""

    QUOTA = "quota"
    """额度或频率超限。"""

    TRANSIENT = "transient"
    """上游临时故障，值得换一条路。"""

    NETWORK = "network"
    """连不上，通常是断网、DNS 污染或代理没配。"""

    INVALID_RESPONSE = "invalid_response"
    """连上了但响应读不懂，例如反爬页面冒充正常返回。"""


# 只有这几类换下一条路才有意义。
RETRYABLE_KINDS = frozenset(
    {
        FailureKind.QUOTA,
        FailureKind.TRANSIENT,
        FailureKind.NETWORK,
        FailureKind.INVALID_RESPONSE,
    }
)


class WebAccessError(Exception):
    """带分类的失败，供路由决定是否继续往下走。"""

    def __init__(
        self,
        kind: FailureKind,
        message: str,
        *,
        source: str = "",
        status: int | None = None,
    ) -> None:
        super().__init__(message)
        self.kind = kind
        self.message = message
        self.source = source
        self.status = status

    @property
    def retryable(self) -> bool:
        return self.kind in RETRYABLE_KINDS

    def describe(self) -> str:
        prefix = f"{self.source} " if self.source else ""
        return f"{prefix}[{self.kind.value}] {self.message}"


def classify_status(status: int) -> FailureKind:
    if status in (401, 403):
        return FailureKind.AUTH
    if status in (400, 422):
        return FailureKind.INVALID_REQUEST
    if status in (402, 429):
        return FailureKind.QUOTA
    if status in (408, 425) or status >= 500:
        return FailureKind.TRANSIENT
    return FailureKind.INVALID_RESPONSE


def classify_httpx_error(exc: httpx.HTTPError) -> FailureKind:
    """把 httpx 异常映射成分类。

    直接看异常类型，不去解析错误文本——文本会随 httpx 版本变。
    """
    if isinstance(exc, httpx.HTTPStatusError):
        return classify_status(exc.response.status_code)
    if isinstance(exc, httpx.TimeoutException):
        return FailureKind.TRANSIENT
    return FailureKind.NETWORK


def from_httpx(exc: httpx.HTTPError, *, source: str) -> WebAccessError:
    kind = classify_httpx_error(exc)
    status = (
        exc.response.status_code if isinstance(exc, httpx.HTTPStatusError) else None
    )
    detail = str(exc) or type(exc).__name__
    return WebAccessError(kind, detail, source=source, status=status)
