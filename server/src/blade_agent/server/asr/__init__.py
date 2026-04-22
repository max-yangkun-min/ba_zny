"""ASR provider 子包：基础协议 + 多家 provider 实现 + 工厂函数。

在旧版本中 asr_bridge.py 只有 Volcengine 一家实现，耦合在一起。现在拆成可切换的
provider：Volcengine（实时 partial）、Qwen（批式 token 流式），通过环境变量
`ASR_PROVIDER` 选择。
"""

from blade_agent.server.asr.base import AsrBridge, AsrCallbacks
from blade_agent.server.asr.factory import build_asr_bridge, resolve_asr_provider

__all__ = [
    "AsrBridge",
    "AsrCallbacks",
    "build_asr_bridge",
    "resolve_asr_provider",
]
