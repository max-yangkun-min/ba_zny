"""Runtime config endpoint — exposes server-side env vars to the frontend."""

from __future__ import annotations

import os
from collections.abc import Callable
from typing import cast
from urllib.parse import urlsplit, urlunsplit

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from blade_agent.server.asr.factory import is_asr_enabled, resolve_asr_provider
from blade_agent.server import deps
from blade_agent.host.checkpoints import is_file_checkpoints_enabled
from blade_agent.host.llm.config import EngineConfig, LLMProfile
from blade_agent.host.llm.compat import REASONING_LEVELS, resolve_compat, resolve_dialect
from blade_agent.host.llm.model_capabilities import (
    ExtractedModels,
    clear_model_capability_overrides,
    fetch_model_capabilities,
)
from blade_agent.server.model_options import (
    ModelOption,
    build_model_options,
    choose_default_model,
    parse_model_aliases,
)
from blade_agent.server.model_catalog import (
    EffectiveModelCatalog,
    is_batch_only_model_id,
    resolve_platform_default,
)

router = APIRouter(prefix="/api/config", tags=["config"])


class RuntimeConfig(BaseModel):
    sentryDsn: str = ""
    posthogKey: str = ""
    posthogHost: str = ""
    asrEnabled: bool = False
    asrProvider: str = "volcengine"
    gisMapUrl: str = ""
    bladeOsPath: str = ""
    publicSharingEnabled: bool = False
    memoryEnabled: bool = False
    checkpointsEnabled: bool = False


class ModelsConfig(BaseModel):
    default: str = ""
    thinkingAvailable: bool = False
    models: list[ModelOption] = Field(default_factory=list)
    # 平台默认模型服务的 OpenAI 兼容地址。业务应用带用户的 PAT 直接调它，
    # 不必再让用户去填地址；同样的值在 /api/admin/model-config 里，但那个接口
    # 只有管理员能读。匿名调用拿不到这个字段（见 get_models_config_route）。
    baseUrl: str = ""


def _clear_model_capability_overrides_for_tests() -> None:
    clear_model_capability_overrides()


@router.get("")
def get_runtime_config() -> RuntimeConfig:
    provider = resolve_asr_provider()
    return RuntimeConfig(
        sentryDsn=os.environ.get("SENTRY_DSN", ""),
        posthogKey=os.environ.get("POSTHOG_KEY", ""),
        posthogHost=os.environ.get("POSTHOG_HOST", ""),
        asrEnabled=is_asr_enabled(provider),
        asrProvider=provider,
        gisMapUrl=os.environ.get("BLADE_GIS_MAP_URL", ""),
        bladeOsPath=os.environ.get("BLADE_OS_PATH", ""),
        publicSharingEnabled=os.environ.get("BLADE_PUBLIC_SHARING", "").lower()
        == "true",
        memoryEnabled=True,
        checkpointsEnabled=is_file_checkpoints_enabled(),
    )


@router.get("/models")
async def get_models_config_route(request: Request) -> ModelsConfig:
    # 按用户令牌鉴权的 Provider 目录因人而异：带上调用者的 PAT 读取
    # 自己的目录快照；拿不到身份或令牌时退回匿名（行为同旧）。
    user_auth: tuple[str, dict[str, str]] | None = None
    authenticated = False
    try:
        auth = await deps.get_current_auth(request)
        authenticated = True
        api_key = deps.get_user_model_pat(auth.user_id) or ""
        if api_key:
            user_auth = (api_key, {"X-User-ID": auth.user_id})
    except HTTPException:
        user_auth = None
    config = get_models_config(user_auth=user_auth)
    if not authenticated:
        # 这个接口鉴权失败时会退回匿名（历史行为），但内网模型服务地址不该匿名可读。
        # 认不出身份就只给模型列表。判据是"认没认出人"，不是"有没有缓存到 PAT"——
        # 刚登录、PAT 还没同步过来的用户同样该拿到地址。
        config.baseUrl = ""
    return config


def get_models_config(
    user_auth: tuple[str, dict[str, str]] | None = None,
) -> ModelsConfig:
    runtime_catalog: EffectiveModelCatalog | None = None
    engine = None
    try:
        engine = deps.get_engine()
        config = engine._config
        profile = getattr(engine, "_profile", None)
        backend = getattr(profile, "backend", config.llm_backend)
        configured_profiles = getattr(engine, "configured_model_profiles", None)
    except AssertionError:
        # Unit tests and standalone callers may use this helper before app startup.
        config = EngineConfig()
        profile = None
        backend = config.llm_backend
        configured_profiles = None
    try:
        if engine is not getattr(deps, "_engine", None):
            raise AssertionError("standalone engine")
        store = deps.get_runtime_model_config_store()
        settings = store.load_settings(deps.get_startup_model_config())
        catalog = deps.get_model_catalog_service().get(settings, user_auth=user_auth)
        default_model, _ = resolve_platform_default(settings, catalog)
        models = catalog.as_extracted_models()
        runtime_catalog = catalog
        base_url = settings.service_config.base_url
    except AssertionError:
        base_url = config.base_url
        default_model = config.model.strip()
        if default_model.lower() == "auto":
            default_model = config._resolve_auto_model()
        models = fetch_model_capabilities(
            base_url=config.base_url,
            api_key=config.api_key.strip(),
        )
    profiles: tuple[LLMProfile, ...] = ()
    if callable(configured_profiles):
        profiles = cast(Callable[[], tuple[LLMProfile, ...]], configured_profiles)()
    if runtime_catalog is not None:
        return _with_base_url(
            _build_runtime_models_config(default_model, runtime_catalog, profiles),
            base_url,
        )
    if not config.base_url.strip():
        return _build_models_config(
            default_model,
            models,
            supports_vision=config.supports_vision,
            thinking_available=_thinking_available(config, backend),
            profiles=profiles,
            base_profile=profile,
        )

    apply_discovered_models = getattr(
        engine, "apply_discovered_model_capabilities", None
    )
    if models is not None and callable(apply_discovered_models):
        apply_discovered_models(models)
    return _with_base_url(
        _build_models_config(
            default_model,
            models,
            supports_vision=config.supports_vision,
            thinking_available=_thinking_available(config, backend),
            profiles=profiles,
            base_profile=profile,
        ),
        base_url,
    )


def _with_base_url(models_config: ModelsConfig, base_url: str) -> ModelsConfig:
    models_config.baseUrl = _without_credentials(base_url)
    return models_config


def _without_credentials(base_url: str) -> str:
    """抹掉 URL 里的用户名密码再对外给。

    管理员填的地址可能带 userinfo（``https://user:pass@host/v1``），也可能把凭据放在
    查询串里（``?api_key=…``、签名 URL）。这个字段所有登录用户都读得到，原样返回等于
    把凭据发给了每个人。解析失败就整个丢掉：宁可让应用退回手工填写，也不能把可能
    带密码的字符串发出去。
    """
    raw = base_url.strip()
    if not raw:
        return ""
    try:
        parsed = urlsplit(raw)
        host = parsed.hostname or ""
        if ":" in host:
            host = f"[{host}]"
        # port 也可能抛（端口不是数字，比如占位符没替换），所以一起放进 try 里：
        # 漏在外面的话整个模型目录接口 500，内置 Web 的模型选择器也跟着坏掉。
        if parsed.port is not None:
            host = f"{host}:{parsed.port}"
    except ValueError:
        return ""
    # query / fragment 一并丢掉：签名 URL、`?api_key=…` 这类把凭据带在查询串里的写法
    # 同样不能对外给。模型服务地址本来就不需要这两段。
    return urlunsplit((parsed.scheme, host, parsed.path, "", ""))


def _thinking_available(config: EngineConfig, backend: str = "") -> bool:
    return (
        resolve_compat(
            config.model,
            config.base_url,
            backend,
            thinking_request_format=config.thinking_request_format,
        ).thinking_request_format
        != "none"
    )


def _build_runtime_models_config(
    default_model: str,
    catalog: EffectiveModelCatalog,
    profiles: tuple[LLMProfile, ...],
) -> ModelsConfig:
    profiles_by_route = {
        (profile.config_id or profile.model): profile for profile in profiles
    }
    options: list[ModelOption] = []
    for item in catalog.models:
        if not item.chat_available:
            continue
        profile = profiles_by_route.get(item.id)
        thinking_available = False
        reasoning_levels: list[str] = []
        default_reasoning_level = ""
        if profile is not None:
            resolution = resolve_dialect(
                profile.model,
                profile.api_base,
                profile.backend,
                dialect=profile.dialect,
                thinking_request_format=profile.thinking_request_format,
                supports_vision_override=profile.supports_vision,
                tool_result_image_mode=profile.tool_result_image_mode,
            )
            manual_reasoning_levels = bool(
                profile.reasoning_effort_map
                and any(
                    value is not None
                    for value in profile.reasoning_effort_map.values()
                )
            )
            thinking_available = bool(
                profile.enable_thinking
                and (
                    resolution.compat.thinking_request_format != "none"
                    or manual_reasoning_levels
                )
            )
            if thinking_available:
                if profile.reasoning_effort_map:
                    # 模型级显式映射是管理员确认后的唯一真相，优先级高于
                    # supports_reasoning_effort。管理员手动填入档位后必须立即
                    # 对用户可见；值为 null 的档位必须立即消失。
                    reasoning_levels = [
                        level
                        for level in REASONING_LEVELS
                        if profile.reasoning_effort_map.get(level) is not None
                    ]
                elif profile.supports_reasoning_effort is not False:
                    reasoning_levels = list(
                        resolution.compat.supported_reasoning_levels()
                    )
            # 管理员没设默认档位时保持为空：开启思考但不发送档位，
            # 由服务端按自身默认深度处理，而不是替用户选一个最低档。
            if profile.reasoning_level in reasoning_levels:
                default_reasoning_level = profile.reasoning_level
            # 思考档位只决定思考下拉框里的选项，不能决定模型是否能聊天。
            # 管理员关闭思考能力，或把全部档位设为不可用时，模型仍应保留
            # 在文本聊天目录中，只是不向用户展示思考档位。
        options.append(
            ModelOption(
                id=item.id,
                label=f"{item.wire_model} · {item.provider_name}",
                inputModalities=list(item.input_modalities),
                supportsImage=item.supports_vision,
                thinkingAvailable=thinking_available,
                reasoningLevels=reasoning_levels,
                defaultReasoningLevel=default_reasoning_level,
            )
        )
    visible_ids = {option.id for option in options}
    visible_default = (
        default_model
        if default_model in visible_ids
        else options[0].id
        if options
        else ""
    )
    return ModelsConfig(
        default=visible_default,
        thinkingAvailable=any(item.thinkingAvailable for item in options),
        models=options,
    )


def _build_models_config(
    default_model: str,
    models: ExtractedModels | None,
    *,
    supports_vision: bool = True,
    thinking_available: bool = False,
    profiles: tuple[LLMProfile, ...] = (),
    base_profile: LLMProfile | None = None,
) -> ModelsConfig:
    model_ids = [
        model_id
        for model_id in (models.ids if models is not None else [])
        if not is_batch_only_model_id(model_id)
    ]
    asr_ids = models.asr_ids if models is not None else set()
    input_modalities_by_id = dict(
        models.input_modalities_by_id if models is not None else {}
    )
    profiles_by_model = {
        profile.model: profile
        for profile in profiles
        if profile.model.strip() and profile.model not in asr_ids
    }
    for profile in profiles_by_model.values():
        if models is None and profile.model not in model_ids:
            model_ids.append(profile.model)
        if profile.model not in model_ids:
            continue
        input_modalities_by_id[profile.model] = (
            ["text", "image"] if profile.supports_vision else ["text"]
        )
    if (
        not model_ids
        and default_model
        and default_model not in asr_ids
        and not is_batch_only_model_id(default_model)
    ):
        model_ids.append(default_model)
    options = _apply_profile_options(
        build_model_options(
            model_ids,
            input_modalities_by_id,
            supports_vision=True,
            thinking_available=thinking_available,
        ),
        profiles_by_model,
        base_profile=base_profile,
    )
    # 聊天输入始终包含用户文本；图片专用或无输入能力的模型不能进入
    # 用户模型列表，也不能成为默认模型。
    options = [item for item in options if "text" in item.inputModalities]
    available_ids = [item.id for item in options]
    if not available_ids:
        return ModelsConfig(
            default="",
            thinkingAvailable=False,
            models=[],
        )
    try:
        resolved_default = choose_default_model(default_model, available_ids)
    except ValueError as exc:
        raise HTTPException(500, str(exc)) from exc
    return ModelsConfig(
        default=resolved_default,
        thinkingAvailable=any(option.thinkingAvailable for option in options),
        models=options,
    )


def _apply_profile_options(
    options: list[ModelOption],
    profiles_by_model: dict[str, LLMProfile],
    *,
    base_profile: LLMProfile | None,
) -> list[ModelOption]:
    aliases = parse_model_aliases()
    resolved: list[ModelOption] = []
    for option in options:
        profile = profiles_by_model.get(option.id)
        if profile is not None:
            resolved.append(
                ModelOption(
                    id=option.id,
                    label=aliases.get(option.id, option.id),
                    inputModalities=(
                        ["text", "image"] if profile.supports_vision else ["text"]
                    ),
                    supportsImage=profile.supports_vision,
                    thinkingAvailable=(
                        resolve_compat(
                            profile.model,
                            profile.api_base,
                            profile.backend,
                            thinking_request_format=profile.thinking_request_format,
                        ).thinking_request_format
                        != "none"
                    ),
                )
            )
            continue
        if base_profile is None:
            resolved.append(option)
            continue
        resolved.append(
            ModelOption(
                id=option.id,
                label=option.label,
                inputModalities=option.inputModalities,
                supportsImage=option.supportsImage,
                thinkingAvailable=(
                    resolve_compat(
                        option.id,
                        base_profile.api_base,
                        base_profile.backend,
                        thinking_request_format=base_profile.thinking_request_format,
                    ).thinking_request_format
                    != "none"
                ),
            )
        )
    return resolved
