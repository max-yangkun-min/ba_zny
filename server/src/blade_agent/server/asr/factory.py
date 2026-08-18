"""ASR provider 工厂：读环境变量 → 选 provider → 构建 bridge。"""

from __future__ import annotations

import os

from blade_agent.server.asr.base import AsrBridge, AsrCallbacks
from blade_agent.server.asr.qwen import QwenAsrBridge, QwenAsrConfig
from blade_agent.server.asr.volcengine import VolcengineAsrBridge, VolcengineAsrConfig


def resolve_asr_provider() -> str:
    """返回当前启用的 provider 名：volcengine | qwen。未显式配置时回退 volcengine。"""
    return (
        os.environ.get("ASR_PROVIDER") or "volcengine"
    ).strip().lower() or "volcengine"


def is_asr_enabled(provider: str | None = None, *, api_key: str | None = None) -> bool:
    """根据选中的 provider 所需变量是否齐全判断 ASR 是否可用。"""
    provider = (provider or resolve_asr_provider()).lower()
    if provider == "qwen":
        return bool(os.environ.get("QWEN_ASR_BASE_URL", "").strip())
    if provider == "volcengine":
        effective_api_key = (
            os.environ.get("ASR_API_KEY", "") if api_key is None else api_key
        )
        return bool(effective_api_key.strip())
    return False


class AsrProviderNotConfigured(RuntimeError):
    """没配齐当前 provider 所需的环境变量。"""


_SUPPORTED_PROVIDERS = ("volcengine", "qwen")


def build_asr_bridge(
    callbacks: AsrCallbacks, *, api_key: str | None = None
) -> AsrBridge:
    """构建当前 env 选中的 ASR bridge。provider 选择权只属于服务端。"""
    name = resolve_asr_provider()
    if name not in _SUPPORTED_PROVIDERS:
        raise AsrProviderNotConfigured(
            f"未知 ASR_PROVIDER: {name!r}（支持 {', '.join(_SUPPORTED_PROVIDERS)}）"
        )
    if name == "qwen":
        base_url = os.environ.get("QWEN_ASR_BASE_URL", "").strip()
        if not base_url:
            raise AsrProviderNotConfigured("未配置 QWEN_ASR_BASE_URL")
        config = QwenAsrConfig(
            base_url=base_url,
            model=os.environ.get("QWEN_ASR_MODEL", "").strip() or "qwen3-asr",
            language=os.environ.get("QWEN_ASR_LANGUAGE", "").strip() or "zh",
            api_key=os.environ.get("QWEN_ASR_API_KEY", "").strip(),
        )
        return QwenAsrBridge(config, callbacks)

    effective_api_key = (
        os.environ.get("ASR_API_KEY", "") if api_key is None else api_key
    ).strip()
    if not effective_api_key:
        raise AsrProviderNotConfigured("未配置 ASR_API_KEY")
    config = VolcengineAsrConfig(
        api_key=effective_api_key,
        resource_id=os.environ.get("ASR_RESOURCE_ID", "").strip()
        or "volc.seedasr.sauc.duration",
    )
    return VolcengineAsrBridge(config, callbacks)
