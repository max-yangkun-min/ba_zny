"""Runtime config endpoint — exposes server-side env vars to the frontend."""

from __future__ import annotations

import asyncio
import os
from collections import Counter
from collections.abc import Callable
from dataclasses import replace
from typing import cast
from urllib.parse import urlsplit, urlunsplit

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field, model_serializer

from blade_agent.server.asr.factory import is_asr_enabled, resolve_asr_provider
from blade_agent.server.asr.settings import AsrSettings, AsrSettingsStore
from blade_agent.server import deps
from blade_agent.host.checkpoints import is_file_checkpoints_enabled
from blade_agent.host.llm.config import EngineConfig, LLMProfile
from blade_agent.host.llm.compat import (
    REASONING_LEVELS,
    resolve_compat,
    resolve_dialect,
)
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
from blade_agent.server.runtime_model_config import (
    DEFAULT_PROVIDER_ID,
    startup_model_auth_mode,
)
from blade_agent.host.skills.registry_url import registry_enabled
from blade_agent.server.nav_config import NavTabSetting
from blade_agent.host.service_endpoints import optional_service_url
from blade_agent.server.sentry_config import SentrySettings
from blade_agent.server.sentry_filter import sentry_environment

router = APIRouter(prefix="/api/config", tags=["config"])


class RuntimeConfig(BaseModel):
    sentryDsn: str = ""
    sentryEnvironment: str = ""
    asrEnabled: bool = False
    asrProvider: str = "volcengine"
    gisMapUrl: str = ""
    bladeOsPath: str = ""
    publicSharingEnabled: bool = False
    memoryEnabled: bool = False
    checkpointsEnabled: bool = False
    # 管理员配置的导航页签（空 = 全用前端默认）。页签语义由前端注册表定义。
    navTabs: list[NavTabSetting] = Field(default_factory=list)
    # Chat 顶部统计条是否展示。默认不展示；访问记录始终开启，不受它影响。
    siteVisitsVisible: bool = False
    # 是否接入了能力中心（blade_hub）。没接入的部署里，依赖它的导航页签
    # （知识库等）不渲染，避免用户看到一个永远打不开的页面。
    hubEnabled: bool = False
    # 是否接入了 blade-os。应用市场页签的"市场应用"选项卡只在接入时展示；
    # "自有应用"不依赖它（本地台账），所以页签本身不整体隐藏。
    osEnabled: bool = False


class ModelsConfig(BaseModel):
    default: str = ""
    thinkingAvailable: bool = False
    models: list[ModelOption] = Field(default_factory=list)
    # 平台默认模型服务的 OpenAI 兼容地址。业务应用带用户的 PAT 直接调它，
    # 不必再让用户去填地址；同样的值在 /api/admin/model-config 里，但那个接口
    # 只有管理员能读。匿名调用拿不到这个字段（见 get_models_config_route）。
    baseUrl: str = ""
    # 直接调 baseUrl 时该用的默认模型名。`default` 是平台内部标识，接了多个
    # provider 时带 `provider-xxx::` 前缀，发给 baseUrl 会被拒，所以直连场景
    # 必须用这个字段而不是 `default`。没有可直调的模型时为空串。
    defaultServiceModel: str = ""
    unavailableProviderIds: list[str] | None = None
    unavailableModelIds: list[str] | None = None

    @model_serializer(mode="wrap")
    def _serialize_without_empty_availability(self, serializer):
        data = serializer(self)
        if data.get("unavailableProviderIds") is None:
            data.pop("unavailableProviderIds", None)
        if data.get("unavailableModelIds") is None:
            data.pop("unavailableModelIds", None)
        return data


def _clear_model_capability_overrides_for_tests() -> None:
    clear_model_capability_overrides()


def _public_nav_tabs() -> list[NavTabSetting]:
    try:
        return deps.get_nav_store().load()
    except AssertionError:
        return []


def _public_site_visits_visible() -> bool:
    try:
        return deps.get_site_visits_store().load().visible
    except AssertionError:
        return False


def _public_sentry_settings() -> SentrySettings:
    try:
        return deps.get_sentry_store().load()
    except AssertionError:
        return SentrySettings(
            dsn=os.environ.get("SENTRY_DSN", "").strip(),
            environment=sentry_environment(),
        )


@router.get("")
def get_runtime_config() -> RuntimeConfig:
    try:
        settings = AsrSettingsStore(deps.get_user_db()).load()
    except AssertionError:
        settings = AsrSettings()
    provider = resolve_asr_provider(settings)
    sentry = _public_sentry_settings()
    return RuntimeConfig(
        sentryDsn=sentry.dsn,
        sentryEnvironment=sentry.resolved_environment(),
        asrEnabled=is_asr_enabled(provider, settings=settings),
        asrProvider=provider,
        gisMapUrl=os.environ.get("BLADE_GIS_MAP_URL", ""),
        bladeOsPath=os.environ.get("BLADE_OS_PATH", ""),
        publicSharingEnabled=os.environ.get("BLADE_PUBLIC_SHARING", "").lower()
        == "true",
        memoryEnabled=True,
        checkpointsEnabled=is_file_checkpoints_enabled(),
        navTabs=_public_nav_tabs(),
        siteVisitsVisible=_public_site_visits_visible(),
        hubEnabled=registry_enabled(),
        osEnabled=bool(optional_service_url("os")),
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
    config = await asyncio.to_thread(get_models_config, user_auth=user_auth)
    if not authenticated:
        # 这个接口鉴权失败时会退回匿名（历史行为），但内网模型服务地址不该匿名可读。
        # 认不出身份就只给模型列表。判据是"认没认出人"，不是"有没有缓存到 PAT"——
        # 刚登录、PAT 还没同步过来的用户同样该拿到地址。
        _clear_direct_service(config)
    return config


def _clear_direct_service(config: ModelsConfig) -> None:
    """去掉直连模型服务需要的那组字段。

    地址、默认模型名、每个模型的服务端名字是一套东西：只给其中一部分，接入方会
    拿着服务端模型名去调一个自己不知道的地址。要么整套都给，要么一个都不给。
    """
    config.baseUrl = ""
    config.defaultServiceModel = ""
    config.models = [
        replace(option, serviceModelId="") if option.serviceModelId else option
        for option in config.models
    ]


def get_models_config(
    user_auth: tuple[str, dict[str, str]] | None = None,
) -> ModelsConfig:
    runtime_catalog: EffectiveModelCatalog | None = None
    # baseUrl 给的是当前生效 Provider 的地址，判断模型在不在这个服务上要跟它比，
    # 不能跟字面的 "default" 比——切换 Provider 之后两者不是一回事。
    service_provider_id = DEFAULT_PROVIDER_ID
    service_auth_mode: str = "current_user"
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
        service_provider_id = settings.active_provider_id
        service_auth_mode = settings.auth_mode
    except AssertionError:
        base_url = config.base_url
        service_auth_mode = startup_model_auth_mode(config.api_key)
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
            _build_runtime_models_config(
                default_model,
                runtime_catalog,
                profiles,
                service_provider_id=service_provider_id,
            ),
            base_url,
            auth_mode=service_auth_mode,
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
            service_base_url=base_url,
        ),
        base_url,
        auth_mode=service_auth_mode,
    )


def _with_base_url(
    models_config: ModelsConfig, base_url: str, *, auth_mode: str = "current_user"
) -> ModelsConfig:
    # 判据是"洗完还剩不剩地址"，不是"管理员填没填"：占位符没替换这类地址
    # （`https://gw:${PORT}/v1`）洗完是空的，这时给出模型名等于告诉接入方
    # 这些模型能直调，可它没有地址可调。
    sanitized = _without_credentials(base_url) if base_url.strip() else ""
    # 这组字段的含义就一句话：**带你自己的 Blade PAT 能直接调这个地址**。只有
    # current_user 满足它，所以这里是白名单不是排除法——fixed_key 要服务端保管的
    # 密钥，PAT 调不通；none 压根不需要凭据，可接入方看到地址照样会带上 PAT，
    # 而那个地址可能是外部服务，PAT 就进了别人的日志。两种都不给。
    if auth_mode != "current_user":
        sanitized = ""
    if not sanitized:
        _clear_direct_service(models_config)
        return models_config
    models_config.baseUrl = sanitized
    models_config.defaultServiceModel = _choose_default_service_model(models_config)
    return models_config


def _choose_default_service_model(models_config: ModelsConfig) -> str:
    """挑一个能直接发给 baseUrl 的默认模型。

    平台默认模型可能来自额外接的 provider，那种模型不在 baseUrl 这个服务上，
    直连场景只能退而求其次给列表里第一个能直调的。
    """
    by_id = {option.id: option for option in models_config.models}
    preferred = by_id.get(models_config.default)
    if preferred is not None and preferred.serviceModelId:
        return preferred.serviceModelId
    return next(
        (
            option.serviceModelId
            for option in models_config.models
            if option.serviceModelId
        ),
        "",
    )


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


def _default_reasoning_level(levels: list[str]) -> str:
    """Pick a supported middle reasoning level when no model default is set."""
    if not levels:
        return ""
    target = REASONING_LEVELS.index("medium")
    return min(
        levels,
        key=lambda level: (
            abs(REASONING_LEVELS.index(level) - target),
            -REASONING_LEVELS.index(level),
        ),
    )


def _build_runtime_models_config(
    default_model: str,
    catalog: EffectiveModelCatalog,
    profiles: tuple[LLMProfile, ...],
    *,
    service_provider_id: str = DEFAULT_PROVIDER_ID,
) -> ModelsConfig:
    profiles_by_route = {
        (profile.config_id or profile.model): profile for profile in profiles
    }
    # Provider 显示名只用来区分「不同服务提供的同名模型」（见模型配置里该字段的说明），
    # 所以只有重名时才往标签里拼。无脑拼上去的话，管理员没填显示名时会退化成模型服务
    # 地址的 hostname（_provider_name），下拉里就变成 `blade-pro · 127.0.0.1` 这种
    # 把部署细节写在用户脸上、又毫无区分作用的标签。
    ambiguous_labels = {
        label
        for label, count in Counter(
            item.display_name or item.wire_model
            for item in catalog.models
            if item.chat_available
        ).items()
        if count > 1
    }
    options: list[ModelOption] = []
    for item in catalog.models:
        if not item.chat_available:
            continue
        label = item.display_name or item.wire_model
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
                # 探测出服务端强制思考时不能把「关」当作可选档位。
                thinking_off_mode=profile.thinking_off_mode or None,
            )
            manual_reasoning_levels = bool(
                profile.reasoning_effort_map
                and any(
                    value is not None for value in profile.reasoning_effort_map.values()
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
                # 只有探测或 Provider 目录明确给出的映射才进入用户能力列表。
                # 不再用方言的完整能力表把 xhigh 映射到 high 后冒充独立档位。
                reasoning_levels = [
                    level
                    for level in REASONING_LEVELS
                    if level != "off"
                    and profile.reasoning_effort_map.get(level) is not None
                ]
                # 「关」是开关语义，不在映射表里：只要方言（或模型级探测结论）
                # 能真正关掉思考，就应该作为选项提供给用户，否则新的开关语义
                # 到不了普通用户，他们只能选最低档强度。
                #
                # 但只有「关」可选时不下发：前端 HomeInput/ChatInput 在无默认
                # 档位时会回退到 reasoningLevels[0]，那会把「关」变成隐式默认，
                # 让用户在不知情的情况下失去思考能力。强度档位全不可用时选择器
                # 本身也没有意义，与「无可用档位则不展示」的既有契约一致。
                if reasoning_levels and resolution.compat.off_supported:
                    reasoning_levels = ["off", *reasoning_levels]
            if profile.reasoning_level in reasoning_levels:
                default_reasoning_level = profile.reasoning_level
            elif reasoning_levels:
                # 未配置时使用中间档（medium）；模型不支持时取最近的可用档位。
                # 「关」不参与选默认值：把「关」当默认会让用户在不知情时失去思考能力。
                default_reasoning_level = _default_reasoning_level(
                    [level for level in reasoning_levels if level != "off"]
                )
            # 思考档位只决定思考下拉框里的选项，不能决定模型是否能聊天。
            # 管理员关闭思考能力，或把全部档位设为不可用时，模型仍应保留
            # 在文本聊天目录中，只是不向用户展示思考档位。
        options.append(
            ModelOption(
                id=item.id,
                label=(
                    f"{label} · {item.provider_name}"
                    if label in ambiguous_labels and item.provider_name
                    else label
                ),
                inputModalities=list(item.input_modalities),
                supportsImage=item.supports_vision,
                thinkingAvailable=thinking_available,
                reasoningLevels=reasoning_levels,
                defaultReasoningLevel=default_reasoning_level,
                # 别的 provider 有自己的地址，它们的模型不在 baseUrl 上
                serviceModelId=(
                    item.wire_model if item.provider_id == service_provider_id else ""
                ),
            )
        )
    # 同一服务内也允许配置同名模型；服务名仍不足以区分时展示路由 ID。
    label_counts = Counter(option.label for option in options)
    used_labels = set(label_counts)
    for index, option in enumerate(options):
        if label_counts[option.label] <= 1:
            continue
        label = f"{option.label} ({option.id})"
        while label in used_labels:
            label = f"{label} ({option.id})"
        used_labels.add(label)
        options[index] = replace(option, label=label)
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
        unavailableProviderIds=sorted(catalog.unavailable_provider_ids) or None,
        unavailableModelIds=sorted(
            item.id for item in catalog.models if not item.chat_available
        )
        or None,
    )


def _build_models_config(
    default_model: str,
    models: ExtractedModels | None,
    *,
    supports_vision: bool = True,
    thinking_available: bool = False,
    profiles: tuple[LLMProfile, ...] = (),
    base_profile: LLMProfile | None = None,
    service_base_url: str = "",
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
    options = [
        replace(
            option,
            serviceModelId=_service_model_id(
                option.id, profiles_by_model.get(option.id), service_base_url
            ),
        )
        for option in options
    ]
    return ModelsConfig(
        default=resolved_default,
        thinkingAvailable=any(option.thinkingAvailable for option in options),
        models=options,
    )


def _service_model_id(
    model_id: str, profile: LLMProfile | None, service_base_url: str
) -> str:
    """这条路径上模型名就是发给服务的名字，只有指向别的地址的 profile 例外。"""
    if not service_base_url.strip():
        return ""
    profile_base = (profile.api_base or "").strip() if profile is not None else ""
    if profile_base and profile_base.rstrip("/") != service_base_url.strip().rstrip(
        "/"
    ):
        return ""
    return model_id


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
