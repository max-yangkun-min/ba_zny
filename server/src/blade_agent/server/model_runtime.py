"""Apply persisted Provider/model settings to the running Engine."""

from __future__ import annotations

from blade_agent.host import Engine
from blade_agent.host.llm.config import EngineConfig

from .model_catalog import EffectiveModelCatalog, resolve_platform_default
from .runtime_model_config import RuntimeModelSettings, merge_model_config


def build_engine_model_configs(
    settings: RuntimeModelSettings,
    catalog: EffectiveModelCatalog,
) -> tuple[tuple[EngineConfig, ...], str]:
    """Compile every enabled catalog entry into an independently routable profile."""
    default_model, _ = resolve_platform_default(settings, catalog)
    if not default_model:
        return (), ""

    configs: dict[str, EngineConfig] = {}
    for item in catalog.models:
        if not item.chat_available:
            continue
        provider = settings.get_provider(item.provider_id)
        if provider is None or not provider.enabled:
            continue
        override = settings.get_override(item.id)
        if override is not None and not override.enabled:
            continue
        configs[item.id] = merge_model_config(
            provider.service_config,
            {
                "model": item.wire_model,
                "model_config_id": item.id,
                "provider_headers": provider.headers,
                "context_window": item.context_window,
                "supports_vision": item.supports_vision,
                # 保留服务级图片能力基线，避免目录结论被误当成环境默认。
                "vision_baseline": provider.service_config.supports_vision,
                **(
                    {"enable_thinking": override.supports_reasoning}
                    if override is not None and override.supports_reasoning is not None
                    else {}
                ),
                **(override.request_params() if override is not None else {}),
            },
        )
    return tuple(configs.values()), default_model


def build_provider_baselines(settings: RuntimeModelSettings) -> dict[str, EngineConfig]:
    """每个启用 Provider 的连接基线（地址、密钥、请求头，不含模型覆盖）。

    引擎用它解析“目录里新出现、尚未应用 profile”的带前缀路由 ID，
    避免把 provider::model 整串当模型名发给默认服务。
    """
    baselines: dict[str, EngineConfig] = {}
    for provider in settings.providers:
        if not provider.enabled or not provider.service_config.base_url.strip():
            continue
        baselines[provider.id] = merge_model_config(
            provider.service_config,
            {"provider_headers": provider.headers},
        )
    return baselines


def apply_runtime_model_settings(
    engine: Engine,
    settings: RuntimeModelSettings,
    catalog: EffectiveModelCatalog,
) -> str:
    configs, default_model = build_engine_model_configs(settings, catalog)
    if not configs or not default_model:
        return ""
    engine.apply_model_configs(
        configs,
        default_model=default_model,
        service_config=settings.service_config,
        provider_baselines=build_provider_baselines(settings),
    )
    engine.apply_discovered_model_capabilities(catalog.as_extracted_models())
    return default_model
