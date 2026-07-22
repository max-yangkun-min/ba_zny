"""在 Socket.IO 握手中拦截 1.1.1 破坏性变更之前的 JavaScript SDK。"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass

#: 1.1.1 是这次 SDK 破坏性变更的唯一版本断点。
MIN_SDK_VERSION = "1.1.1"

#: 新 SDK 的包名。旧包名 agent-kit 一律拒绝。
SDK_NAME = "agent-client"
LEGACY_SDK_NAME = "agent-kit"
INTERNAL_CLIENT_NAME = "blade-server"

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


def server_version() -> str:
    """返回 Git Tag 注入的镜像版本；本地开发使用 development。"""
    return os.environ.get("BLADE_AGENT_VERSION", "").removeprefix("v") or "development"


def version_payload() -> dict[str, str]:
    """`GET /api/version` 仅报告发布版本和本次固定断点。"""
    return {"version": server_version(), "min_sdk": MIN_SDK_VERSION}


def mismatch_detail(identity: SdkIdentity) -> dict[str, str]:
    """构造结构化的版本不匹配错误体，包含双方版本号与建议动作。"""
    if identity.name == LEGACY_SDK_NAME:
        hint = (
            f"Server {server_version()} 不再支持 @blade-hq/agent-kit。"
            f"请改用 @blade-hq/agent-client {MIN_SDK_VERSION} 及以上接入。"
        )
    else:
        hint = (
            f"该 Server 要求 SDK {MIN_SDK_VERSION} 及以上，"
            f"当前为 {identity.name} {identity.version}，请升级 SDK。"
        )
    return {
        "code": "sdk_version_mismatch",
        "server_version": server_version(),
        "min_sdk": MIN_SDK_VERSION,
        "client_sdk": f"{identity.name}/{identity.version}",
        "hint": hint,
    }


def undeclared_detail() -> dict[str, str]:
    """构造旧 SDK 未声明身份时的升级提示。"""
    return {
        "code": "sdk_version_mismatch",
        "server_version": server_version(),
        "min_sdk": MIN_SDK_VERSION,
        "client_sdk": "undeclared",
        "hint": (
            f"该 Server 要求 @blade-hq/agent-client {MIN_SDK_VERSION} 及以上，"
            "当前客户端未声明 SDK 版本，请升级 SDK。"
        ),
    }


def check_sdk_identity(identity: SdkIdentity | None) -> dict[str, str] | None:
    """校验客户端在握手里声明的 SDK 身份。

    返回 None 表示放行；返回 dict 表示拒绝，内容为结构化错误体。

    未声明身份视为 1.1.1 之前的旧 SDK；明确声明的非 JavaScript 客户端不参与断点判断。
    """
    if identity is None:
        return undeclared_detail()
    if identity.name == INTERNAL_CLIENT_NAME:
        return None
    if identity.name == LEGACY_SDK_NAME:
        return mismatch_detail(identity)
    if identity.name != SDK_NAME:
        # 未知 SDK 实现（如第三方自建客户端）不做版本假设，放行。
        return None
    version = _core_version(identity.version)
    if version is None or version < (1, 1, 1):  # 本次唯一断点，不演化为协议版本。
        return mismatch_detail(identity)
    return None


def check_socket_auth(auth: dict | None) -> dict[str, str] | None:
    """校验 Socket.IO 握手 auth 中声明的 SDK 身份，语义同 check_sdk_identity。"""
    if not isinstance(auth, dict):
        return undeclared_detail()
    name = auth.get("sdk")
    version = auth.get("sdk_version")
    if not isinstance(name, str) or not name.strip():
        return undeclared_detail()
    if not isinstance(version, str) or not version.strip():
        return undeclared_detail()
    return check_sdk_identity(SdkIdentity(name=name, version=version))
