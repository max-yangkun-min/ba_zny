"""根据管理员运行时配置构造 ASR bridge。"""

from __future__ import annotations

from typing import cast

from blade_agent.server.asr.base import AsrBridge, AsrCallbacks
from blade_agent.server.asr.qwen import QwenAsrApiMode, QwenAsrBridge, QwenAsrConfig
from blade_agent.server.asr.settings import AsrSettings
from blade_agent.server.asr.volcengine import VolcengineAsrBridge, VolcengineAsrConfig


ASR_CONFIG_HOTFIX_VERSION = "runtime-settings-20260821"
_SUPPORTED_PROVIDERS = ("volcengine", "qwen")


def _default_settings() -> AsrSettings:
    """没有管理员保存配置时保持禁用，不从进程环境读取 ASR 参数。"""

    return AsrSettings()


def resolve_asr_provider(settings: AsrSettings | None = None) -> str:
    """返回当前 provider；传入 settings 时完全不依赖进程环境。"""

    return (settings or _default_settings()).provider


def is_asr_enabled(
    provider: str | None = None,
    *,
    api_key: str | None = None,
    settings: AsrSettings | None = None,
) -> bool:
    """根据当前运行时配置判断 ASR 是否可用。"""

    effective = settings or _default_settings()
    name = (provider or effective.provider).lower()
    if name == "qwen":
        return bool(effective.base_url.strip())
    if name == "volcengine":
        key = effective.api_key if api_key is None else api_key
        return bool(key.strip())
    return False


class AsrProviderNotConfigured(RuntimeError):
    """当前 provider 的运行时配置不完整。"""


def build_asr_bridge(
    callbacks: AsrCallbacks,
    *,
    settings: AsrSettings | None = None,
    api_key: str | None = None,
) -> AsrBridge:
    """为一次录音创建 bridge；管理员保存后下一次调用立即使用新值。"""

    effective = settings or _default_settings()
    name = resolve_asr_provider(effective)
    if name not in _SUPPORTED_PROVIDERS:
        raise AsrProviderNotConfigured(
            f"未知语音服务: {name!r}（支持 {', '.join(_SUPPORTED_PROVIDERS)}）"
        )
    if name == "qwen":
        if not effective.base_url:
            raise AsrProviderNotConfigured("未配置 Qwen 服务地址")
        return QwenAsrBridge(
            QwenAsrConfig(
                base_url=effective.base_url,
                model=effective.model,
                language=effective.language,
                api_key=effective.api_key,
                api_mode=cast(QwenAsrApiMode, effective.api_mode),
                stream=effective.stream,
            ),
            callbacks,
        )

    effective_api_key = (effective.api_key if api_key is None else api_key).strip()
    if not effective_api_key:
        raise AsrProviderNotConfigured("未配置豆包 Seed-ASR 服务密钥")
    return VolcengineAsrBridge(
        VolcengineAsrConfig(
            api_key=effective_api_key,
            endpoint=effective.base_url
            or "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel",
            resource_id=effective.resource_id,
        ),
        callbacks,
    )
