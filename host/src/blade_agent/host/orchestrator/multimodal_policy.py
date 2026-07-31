"""Request-scoped multimodal policy for chat orchestration."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, replace

from blade_agent.core.runtime.types import LLMRequestConfig

from ..llm.config import EngineConfig, LLMProfile
from ..llm.model_capabilities import (
    fetch_model_capabilities,
    is_model_marked_text_only,
)


@dataclass(frozen=True, slots=True)
class MultimodalPolicy:
    model: str
    supports_image_input: bool
    source: str = "fallback"


def build_multimodal_policy(
    *,
    profile: LLMProfile | None,
    llm_config: LLMRequestConfig,
) -> MultimodalPolicy:
    if profile is None:
        profile = EngineConfig().create_profile()
    requested_model = (llm_config.model or "").strip()
    # 会话保存的是 Blade 内部路由 ID（provider::model），Provider 请求使用
    # profile.model 中的真实模型 ID。路由已解析到对应 profile 时，不能再把
    # 内部 ID 覆盖回 profile，否则 /models 永远匹配不到并误判为不支持图片。
    request_config = (
        replace(llm_config, model=profile.model)
        if requested_model and requested_model == profile.config_id
        else llm_config
    )
    profile = profile.with_request(request_config)
    model = (getattr(profile, "model", "") or requested_model).strip()
    supports_vision = bool(getattr(profile, "supports_vision", True))
    api_base = str(getattr(profile, "api_base", "") or "")
    api_key = str(getattr(profile, "api_key", "") or "")
    if not supports_vision:
        return MultimodalPolicy(model=model, supports_image_input=False, source="config")
    if model and is_model_marked_text_only(api_base, model):
        return MultimodalPolicy(model=model, supports_image_input=False, source="runtime")
    if profile.model_capabilities_resolved:
        return MultimodalPolicy(
            model=model,
            supports_image_input=True,
            source="profile",
        )

    capabilities = fetch_model_capabilities(base_url=api_base, api_key=api_key)
    if capabilities is not None and capabilities.resolve_model_id(model) is not None:
        return MultimodalPolicy(
            model=model,
            supports_image_input=capabilities.supports_image(
                model,
                supports_vision=supports_vision,
            ),
            source="remote",
        )

    return MultimodalPolicy(
        model=model,
        supports_image_input=False,
        source="fallback",
    )


async def build_multimodal_policy_async(
    *,
    profile: LLMProfile | None,
    llm_config: LLMRequestConfig,
) -> MultimodalPolicy:
    return await asyncio.to_thread(
        build_multimodal_policy,
        profile=profile,
        llm_config=llm_config,
    )
