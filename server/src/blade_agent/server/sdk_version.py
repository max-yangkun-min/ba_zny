"""Server 版本信息。

原本这里还负责在 Socket.IO 握手里拦截 1.1.1 之前的 JavaScript SDK，
现已去掉——1.0.x 存量接入方的事件协议与当前 Server 一致，拦下来弊大于利。
见 CLAUDE.md 兼容性一节。
"""

from __future__ import annotations

import os

#: `GET /api/version` 报告的 SDK 断点，仅供接入方自查，Server 不再据此拒绝连接。
MIN_SDK_VERSION = "1.1.1"

#: 集群内部代理在 Socket.IO 握手里声明的客户端名。
INTERNAL_CLIENT_NAME = "blade-server"


def server_version() -> str:
    """返回 Git Tag 注入的镜像版本；本地开发使用 development。"""
    return os.environ.get("BLADE_AGENT_VERSION", "").removeprefix("v") or "development"


def version_payload() -> dict[str, str]:
    """`GET /api/version` 仅报告发布版本和本次固定断点。"""
    return {"version": server_version(), "min_sdk": MIN_SDK_VERSION}
