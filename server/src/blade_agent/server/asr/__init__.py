"""ASR provider 子包：基础协议 + 多家 provider 实现 + 工厂函数。

在旧版本中 asr_bridge.py 只有 Volcengine 一家实现，耦合在一起。现在拆成可切换的
provider：Volcengine（实时 partial）、Qwen（批式 token 流式），通过管理员运行时配置
选择；未保存管理员配置时保持禁用，不读取 ASR 环境变量。
"""

from blade_agent.server.asr.base import AsrBridge, AsrCallbacks
from blade_agent.server.asr.factory import build_asr_bridge, resolve_asr_provider

__all__ = [
    "AsrBridge",
    "AsrCallbacks",
    "build_asr_bridge",
    "resolve_asr_provider",
]
