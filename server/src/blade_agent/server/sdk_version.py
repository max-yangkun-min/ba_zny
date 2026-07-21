"""SDK 与 Server 的版本握手（Server 侧）。

本次 SDK 拆分是一次性破坏性升级：旧 `@blade-hq/agent-kit` 与新 Server、
新 SDK 与旧 Server 都不能工作。握手的目的不是兼容，而是把「新旧组合失配」
从难以理解的运行时异常变成一句明确的升级指引。

方向一：SDK 连接前查 `GET /api/version`，版本不够就拒绝连接（SDK 侧实现）。
方向二（本文件）：Server 在 **Socket.IO 握手**校验客户端声明的 SDK 名称与版本，
旧客户端收到结构化的连接拒绝原因。

REST 接口一律不做版本校验：长尾接口设计上就让第三方用原生 fetch 直接调
（不带 SDK 标头），curl 与 Swagger 调试同理，都是合法的「未声明」请求。
版本把关只放在 Socket.IO 这一条受控通道上。
"""

from __future__ import annotations

import re
from dataclasses import dataclass

#: 本 Server 的协议版本。1.1.1 起为新 SDK 协议；低于此版本只能配 agent-kit 1.1.0。
#: 这是协议兼容版本，独立于 Python 包版本——协议不变时不需要跟着包版本走。
SERVER_PROTOCOL_VERSION = "1.1.1"

#: 本 Server 接受的最低 SDK 版本。将来再出现协议不兼容时只需抬高此值，
#: SDK 侧无需改判断逻辑，这是避免下一次破坏性升级再痛一遍的关键。
MIN_SDK_VERSION = "2.0.0"

#: 新 SDK 的包名。旧包名 agent-kit 一律拒绝。
SDK_NAME = "agent-client"
LEGACY_SDK_NAME = "agent-kit"

_VERSION_RE = re.compile(r"^(\d+)\.(\d+)\.(\d+)")


@dataclass(frozen=True)
class SdkIdentity:
    """客户端声明的 SDK 身份。"""

    name: str
    version: str


def _core_version(version: str) -> tuple[int, int, int] | None:
    match = _VERSION_RE.match(version.strip())
    if match is None:
        return None
    return int(match.group(1)), int(match.group(2)), int(match.group(3))


def is_prerelease(version: str) -> bool:
    """预发布/开发版不参与拦截，避免卡住开发环境。"""
    trimmed = version.strip()
    if _core_version(trimmed) is None:
        return True
    return "-" in trimmed or "+" in trimmed


def compare_versions(left: str, right: str) -> int:
    """left < right 返回负数，相等返回 0，left > right 返回正数。无法解析时返回 0。"""
    a = _core_version(left)
    b = _core_version(right)
    if a is None or b is None:
        return 0
    return (a > b) - (a < b)


def version_payload() -> dict[str, str]:
    """`GET /api/version` 的响应体。"""
    return {"version": SERVER_PROTOCOL_VERSION, "min_sdk": MIN_SDK_VERSION}


def mismatch_detail(identity: SdkIdentity) -> dict[str, str]:
    """构造结构化的版本不匹配错误体，包含双方版本号与建议动作。"""
    if identity.name == LEGACY_SDK_NAME:
        hint = (
            f"Server 已升级到 {SERVER_PROTOCOL_VERSION}，不再支持 @blade-hq/agent-kit。"
            f"请改用 @blade-hq/agent-client {MIN_SDK_VERSION} 及以上接入。"
        )
    else:
        hint = (
            f"该 Server 要求 SDK {MIN_SDK_VERSION} 及以上，"
            f"当前为 {identity.name} {identity.version}，请升级 SDK。"
        )
    return {
        "code": "sdk_version_mismatch",
        "server_version": SERVER_PROTOCOL_VERSION,
        "min_sdk": MIN_SDK_VERSION,
        "client_sdk": f"{identity.name}/{identity.version}",
        "hint": hint,
    }


def check_sdk_identity(identity: SdkIdentity | None) -> dict[str, str] | None:
    """校验客户端在握手里声明的 SDK 身份。

    返回 None 表示放行；返回 dict 表示拒绝，内容为结构化错误体。

    只对**已声明**身份的握手判定。未声明的握手一律放行：本 PR 落地过程中
    第一方 apps/web 尚未迁到新 SDK（也不声明），不能被误伤。等 apps/web 全部
    改吃新 SDK、都会声明身份后，可再把「未声明即拒绝」打开（见
    docs/specs/260720-agent-sdk-v3/known-issues.md）。
    """
    if identity is None:
        return None
    if identity.name == LEGACY_SDK_NAME:
        return mismatch_detail(identity)
    if identity.name != SDK_NAME:
        # 未知 SDK 实现（如第三方自建客户端）不做版本假设，放行。
        return None
    if is_prerelease(identity.version):
        return None
    if compare_versions(identity.version, MIN_SDK_VERSION) < 0:
        return mismatch_detail(identity)
    return None


def check_socket_auth(auth: dict | None) -> dict[str, str] | None:
    """校验 Socket.IO 握手 auth 中声明的 SDK 身份，语义同 check_sdk_identity。"""
    if not isinstance(auth, dict):
        return None
    name = auth.get("sdk")
    version = auth.get("sdk_version")
    if not isinstance(name, str) or not isinstance(version, str):
        return None
    return check_sdk_identity(SdkIdentity(name=name, version=version))
