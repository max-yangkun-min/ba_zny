"""Administrator-only model service and model configuration management."""

from __future__ import annotations

import logging
from dataclasses import replace
from datetime import datetime, timezone
from typing import Annotated, Any
from urllib.parse import urlsplit
from uuid import uuid4

import httpx
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, field_validator

from blade_agent.host import Engine
from blade_agent.host.llm.app_identity import merge_app_identity_headers
from blade_agent.host.llm.compat import (
    DIALECT_LABELS,
    DIALECTS,
    REASONING_LEVELS,
    THINKING_OFF_MODE_LABELS,
    OpenAICompat,
    ThinkingOffMode,
    ThinkingRequestFormat,
    ThinkingRequestFormatSetting,
    normalize_reasoning_level,
    resolve_compat,
    resolve_dialect,
    suggest_dialect,
)
from blade_agent.host.llm.config import EngineConfig, get_ssl_verify
from blade_agent.host.llm.errors import safe_http_error_message
from blade_agent.host.llm.model_capabilities import (
    clear_model_capability_overrides,
    clear_model_text_only_override,
    fetch_model_capabilities,
    read_model_capabilities,
)
from blade_agent.host.llm.personal_transport import endpoint, sync_transport, validate_url
from blade_agent.server import deps, personal_models
from blade_agent.server.auth import PLATFORM_USER_ID, AuthenticatedUser
from blade_agent.server.model_catalog import (
    EffectiveModel,
    EffectiveModelCatalog,
    ModelCatalogService,
    resolve_platform_default,
)
from blade_agent.server.model_runtime import apply_runtime_model_settings
from blade_agent.server.platform_config_fanout import (
    VisionResetTarget,
    config_apply_lock,
    publish_reload,
)
from blade_agent.server.model_options import parse_model_aliases
from blade_agent.server.runtime_model_config import (
    DEFAULT_PROVIDER_ID,
    personal_service_baseline,
    ModelAuthMode,
    RuntimeModelOverride,
    RuntimeModelSettings,
    RuntimeModelSettingsStore,
    RuntimeProviderSpec,
    make_model_config_id,
    merge_model_config,
)

from .admin_env import _require_admin

logger = logging.getLogger(__name__)


class ModelConfigScope:
    """Which configuration a request reads and writes.

    The administrator surface uses ``PLATFORM_USER_ID``. The per-user router
    overrides this dependency so the same handlers serve one caller's settings.
    Keeping it a dependency rather than a handler argument means no handler can
    pass an arbitrary owner.
    """

    def __init__(self, owner: str = PLATFORM_USER_ID) -> None:
        self.owner = owner


def get_model_config_scope() -> ModelConfigScope:
    return ModelConfigScope()


def get_model_config_auth(
    auth: AuthenticatedUser = Depends(_require_admin),
) -> AuthenticatedUser:
    """Administrator gate for the platform surface.

    The per-user router replaces this dependency with the caller's own identity,
    so the handlers below stay identical for both surfaces.
    """
    return auth


def get_model_config_store(
    scope: ModelConfigScope = Depends(get_model_config_scope),
    platform_store: RuntimeModelSettingsStore = Depends(deps.get_runtime_model_config_store),
) -> RuntimeModelSettingsStore:
    if platform_store.owner == scope.owner:
        return platform_store
    return platform_store.bound_to(scope.owner)

ADMIN_MODEL_CONFIG_PREFIX = "/api/admin/model-config"
router = APIRouter(prefix=ADMIN_MODEL_CONFIG_PREFIX, tags=["admin-model-config"])

PROVIDER_NAMES = {
    "openai": "OpenAI",
    "openrouter": "OpenRouter",
    "together": "Together",
    "moonshot-official": "月之暗面",
    "deepseek-official": "DeepSeek",
    "zai-glm": "智谱 Z.AI",
    "qwen-thinking": "阿里云百炼",
    "dashscope-kimi": "阿里云百炼",
    "minimax-m2": "MiniMax",
    "kimi-k2.5": "Kimi",
    "sglang-qwen": "SGLang / vLLM",
    "default": "自定义服务",
}


class ModelServiceResponse(BaseModel):
    name: str
    base_url: str
    api_key_configured: bool
    thinking_request_format: ThinkingRequestFormatSetting
    effective_thinking_request_format: ThinkingRequestFormat
    # 关闭思考的语义分类（disable / effort_none / omit / unsupported），
    # 用于界面明确标出「关」到底关掉了什么。
    thinking_off_mode: ThinkingOffMode
    thinking_off_mode_label: str
    thinking_off_supported: bool
    auth_mode: ModelAuthMode
    # 服务级方言只是新增模型条目时的默认值，模型级选择优先。
    dialect: str = "auto"
    suggested_dialect: str = "default"
    suggested_matched_by: str = "fallback"
    suggested_evidence: str = ""


class ModelDetailsResponse(BaseModel):
    id: str
    label: str
    display_name: str = ""
    enabled: bool = True
    chat_availability: str = "available"
    disabled_reason: str = ""
    disabled_by: str | None = None
    disabled_at: str | None = None
    context_window: int
    supports_text: bool = True
    supports_vision: bool
    supports_reasoning: bool = False
    reasoning_capability_probed: bool = False
    # "" 表示跟随服务默认；effective_* 是实际生效值，供管理员核对。
    dialect: str = ""
    effective_dialect: str = "default"
    dialect_matched_by: str = "fallback"
    dialect_evidence: str = ""
    supported_reasoning_levels: list[str] = []
    reasoning_level: str = ""
    reasoning_effort_map: dict[str, str | None] = Field(default_factory=dict)
    effective_reasoning_effort_map: dict[str, str | None] = Field(default_factory=dict)
    # "" 表示跟随方言推导。探测出服务端强制思考时保存 "unsupported"。
    thinking_off_mode: str = ""
    effective_thinking_off_mode: ThinkingOffMode = "omit"
    supports_developer_role: bool = True
    supports_reasoning_effort: bool = True
    supports_stream_usage: bool = True
    max_tokens: int | None = None
    max_tokens_field: str = ""
    effective_max_tokens_field: str = "max_completion_tokens"
    temperature: float | None = None
    top_p: float | None = None
    send_tool_choice: bool | None = None
    tool_choice: str = "omit"
    extra_body: dict[str, Any] | None = None
    probed_at: str | None = None
    probe_summary: str | None = None


class DialectOptionResponse(BaseModel):
    id: str
    label: str
    thinking_request_format: str
    thinking_off_mode: ThinkingOffMode
    thinking_off_mode_label: str
    thinking_off_supported: bool
    supported_reasoning_levels: list[str]
    reasoning_effort_map: dict[str, str | None]


class ModelConfigResponse(BaseModel):
    id: str
    provider_id: str
    provider_name: str
    model: ModelDetailsResponse
    source: str
    overridden: bool = False


class ProviderConfigResponse(BaseModel):
    id: str
    name: str
    service: ModelServiceResponse
    enabled: bool
    headers: dict[str, str] = Field(default_factory=dict)
    model_count: int = 0
    last_synced_at: str | None = None
    last_sync_error: str | None = None


class ModelConfigCollectionResponse(BaseModel):
    service: ModelServiceResponse
    providers: list[ProviderConfigResponse] = Field(default_factory=list)
    active_provider_id: str = "default"
    items: list[ModelConfigResponse]
    dialects: list[DialectOptionResponse] = []
    default_model_id: str
    default_source: str
    admin_default_model_id: str | None = None
    admin_default_available: bool = False
    source: str
    catalog_incomplete: bool = False
    catalog_stale: bool = False
    provider_errors: dict[str, str] = Field(default_factory=dict)


class ModelServiceInput(BaseModel):
    base_url: Annotated[str, Field(min_length=1, max_length=2_000)]
    api_key: Annotated[str | None, Field(max_length=8_000)] = None
    thinking_request_format: ThinkingRequestFormatSetting = "auto"
    auth_mode: ModelAuthMode = "fixed_key"

    @field_validator("base_url")
    @classmethod
    def validate_base_url(cls, value: str) -> str:
        value = value.strip().rstrip("/")
        if not value:
            raise ValueError("模型服务地址不能为空")
        parsed = urlsplit(value)
        if parsed.scheme not in {"http", "https"} or not parsed.netloc:
            raise ValueError("服务地址必须是有效的 HTTP 或 HTTPS 地址")
        return value


class ProviderConfigInput(BaseModel):
    name: Annotated[str, Field(min_length=1, max_length=100)]
    service: ModelServiceInput
    headers: dict[str, str] = Field(default_factory=dict)
    enabled: bool = True
    proxy_url: str | None = None
    verify_ssl: bool | None = None
    models: list[ModelDetailsInput] = Field(default_factory=list)

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str) -> str:
        return value.strip()


class ModelDetailsInput(BaseModel):
    id: Annotated[str, Field(min_length=1, max_length=300)]
    provider_id: Annotated[str | None, Field(max_length=100)] = None
    display_name: Annotated[str, Field(max_length=200)] = ""
    enabled: bool = True
    context_window: Annotated[int | None, Field(ge=1, le=10_000_000)] = None
    supports_text: bool = True
    # None means "not stated": the catalogue (or the service baseline) decides.
    supports_vision: bool | None = None
    supports_reasoning: bool | None = None
    reasoning_capability_probed: bool | None = None
    # 留空 / None 表示跟随服务默认，不写入模型级覆盖。
    dialect: str = ""
    reasoning_level: str = ""
    reasoning_effort_map: dict[str, str | None] = Field(default_factory=dict)
    thinking_off_mode: str = ""
    supports_developer_role: bool | None = None
    supports_reasoning_effort: bool | None = None
    supports_stream_usage: bool | None = None
    max_tokens: Annotated[int | None, Field(ge=1, le=10_000_000)] = None
    max_tokens_field: str = ""
    temperature: Annotated[float | None, Field(ge=0, le=2)] = None
    top_p: Annotated[float | None, Field(ge=0, le=1)] = None
    send_tool_choice: bool | None = None
    tool_choice: str = "omit"
    extra_body: dict[str, Any] | None = None

    @field_validator("id")
    @classmethod
    def validate_id(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("模型名称不能为空")
        return value

    @field_validator("dialect")
    @classmethod
    def validate_dialect(cls, value: str) -> str:
        value = (value or "").strip()
        if value and value != "auto" and value not in DIALECTS:
            raise ValueError(f"未知的服务方言：{value}")
        return value

    @field_validator("reasoning_level")
    @classmethod
    def validate_reasoning_level(cls, value: str) -> str:
        value = (value or "").strip()
        if value and normalize_reasoning_level(value) is None:
            raise ValueError(f"未知的思考档位：{value}")
        return value

    @field_validator("reasoning_effort_map")
    @classmethod
    def normalize_reasoning_effort_map(
        cls, value: dict[str, str | None]
    ) -> dict[str, str | None]:
        return {
            level: (
                None
                if effort is None
                or not effort.strip()
                or effort.strip().lower() == "null"
                else effort.strip()
            )
            for level, effort in value.items()
        }

    @field_validator("max_tokens_field")
    @classmethod
    def validate_max_tokens_field(cls, value: str) -> str:
        value = (value or "").strip()
        if value and value not in {"auto", "max_tokens", "max_completion_tokens"}:
            raise ValueError(f"未知的 max_tokens 字段名：{value}")
        return value

    @field_validator("tool_choice")
    @classmethod
    def validate_tool_choice(cls, value: str) -> str:
        value = (value or "omit").strip() or "omit"
        if value not in {"omit", "auto", "required", "none"}:
            raise ValueError(f"未知的工具选择：{value}")
        return value


class ModelConfigInput(BaseModel):
    model: ModelDetailsInput


class ModelProbeRequest(BaseModel):
    model_id: Annotated[str, Field(min_length=1, max_length=300)]

    @field_validator("model_id")
    @classmethod
    def validate_model_id(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("模型名称不能为空")
        return value


class ModelCandidatesRequest(BaseModel):
    service: ModelServiceInput
    headers: dict[str, str] = Field(default_factory=dict)
    proxy_url: str = ""
    verify_ssl: bool = True
    # 编辑已保存 Provider 时传入其 ID：草稿没带密钥时才能复用该 Provider
    # 已保存的密钥，而不是错用默认 Provider 的。
    provider_id: Annotated[str | None, Field(max_length=100)] = None


class ContextWindowDetectionResponse(BaseModel):
    service_name: str
    model_id: str
    context_window: int


class ModelConfigTestResponse(BaseModel):
    ok: bool
    service_name: str
    model_id: str


class ModelCandidatesResponse(BaseModel):
    service_name: str
    models: list[str]


def _as_off_mode(value: str | None) -> ThinkingOffMode | None:
    """把存储层的自由字符串收窄为已知的关闭方式，避免把脏值当成配置。"""
    if value in ("disable", "effort_none", "omit", "unsupported"):
        return value  # type: ignore[return-value]
    return None


def _compat(config: EngineConfig):
    return resolve_compat(
        config.model,
        config.base_url,
        config.llm_backend,
        thinking_request_format=config.thinking_request_format,
    )


def _service_name(config: EngineConfig) -> str:
    return PROVIDER_NAMES.get(_compat(config).family, "自定义服务")


def _dialect_options() -> list[DialectOptionResponse]:
    return [
        DialectOptionResponse(
            id=dialect_id,
            label=DIALECT_LABELS.get(dialect_id, dialect_id),
            thinking_request_format=compat.thinking_request_format,
            thinking_off_mode=compat.off_mode,
            thinking_off_mode_label=THINKING_OFF_MODE_LABELS[compat.off_mode],
            thinking_off_supported=compat.off_supported,
            supported_reasoning_levels=list(compat.supported_reasoning_levels()),
            reasoning_effort_map=_reasoning_effort_map(compat),
        )
        for dialect_id, compat in DIALECTS.items()
    ]


def _reasoning_effort_map(compat: OpenAICompat) -> dict[str, str | None]:
    return {level: compat.effort_for(level) for level in REASONING_LEVELS}


def _catalog_auth(
    auth_mode: ModelAuthMode,
    config: EngineConfig,
    auth: AuthenticatedUser,
) -> tuple[str, dict[str, str]]:
    if auth_mode == "current_user":
        api_key = deps.get_user_model_pat(auth.user_id) or ""
        if not api_key:
            raise HTTPException(
                status_code=422,
                detail="当前账号没有可用的访问令牌，请先在设置中生成访问令牌",
            )
        return api_key, {"X-User-ID": auth.user_id}
    if auth_mode == "fixed_key":
        return config.api_key, {}
    return "", {}


def _user_catalog_auth(auth: AuthenticatedUser) -> tuple[str, dict[str, str]] | None:
    """按用户令牌鉴权的 Provider 刷新目录时用发起人的 PAT；没有则退回匿名。"""
    api_key = deps.get_user_model_pat(auth.user_id) or ""
    if not api_key:
        return None
    return api_key, {"X-User-ID": auth.user_id}


def _service_response(
    config: EngineConfig,
    auth_mode: ModelAuthMode,
    encrypted_api_key: str = "",
) -> ModelServiceResponse:
    compat = _compat(config)
    suggestion = suggest_dialect(config.model, config.base_url, config.llm_backend)
    return ModelServiceResponse(
        name=PROVIDER_NAMES.get(compat.family, "自定义服务"),
        base_url=config.base_url,
        api_key_configured=bool(config.api_key or encrypted_api_key),
        thinking_request_format=config.thinking_request_format,
        effective_thinking_request_format=compat.thinking_request_format,
        thinking_off_mode=compat.off_mode,
        thinking_off_mode_label=THINKING_OFF_MODE_LABELS[compat.off_mode],
        thinking_off_supported=compat.off_supported,
        auth_mode=auth_mode,
        dialect=config.dialect,
        suggested_dialect=suggestion.dialect,
        suggested_matched_by=suggestion.matched_by,
        suggested_evidence=suggestion.evidence,
    )


def _entry_response(
    item: EffectiveModel,
    aliases: dict[str, str],
    settings: RuntimeModelSettings,
) -> ModelConfigResponse:
    override = settings.get_override(item.id)
    provider = settings.get_provider(item.provider_id)
    service = (
        provider.service_config if provider is not None else settings.service_config
    )
    resolution = resolve_dialect(
        item.wire_model,
        service.base_url,
        service.llm_backend,
        dialect=(
            override.dialect if override and override.dialect else service.dialect
        ),
        thinking_request_format=service.thinking_request_format,
    )
    detected_reasoning_map = (
        dict(override.reasoning_effort_map)
        if override is not None
        and override.probed_at is not None
        and override.reasoning_effort_map is not None
        else dict(item.reasoning_effort_map)
    )
    supported_reasoning_levels = [
        level
        for level in REASONING_LEVELS
        if detected_reasoning_map.get(level) is not None
    ]
    return ModelConfigResponse(
        id=item.id,
        provider_id=item.provider_id,
        provider_name=item.provider_name,
        model=ModelDetailsResponse(
            id=item.wire_model,
            label=(
                override.display_name
                if override is not None and override.display_name
                else aliases.get(item.wire_model, item.wire_model)
            ),
            display_name=(override.display_name if override is not None else ""),
            enabled=item.configured_enabled,
            chat_availability=item.chat_availability,
            disabled_reason=item.disabled_reason,
            disabled_by=override.disabled_by if override else None,
            disabled_at=override.disabled_at if override else None,
            context_window=item.context_window,
            supports_text=(
                override.supports_text
                if override is not None and override.supports_text is not None
                else "text" in item.input_modalities
            ),
            supports_vision=item.supports_vision,
            supports_reasoning=item.supports_reasoning,
            reasoning_capability_probed=item.reasoning_capability_probed,
            dialect=(override.dialect if override and override.dialect else ""),
            effective_dialect=resolution.match.dialect,
            dialect_matched_by=resolution.match.matched_by,
            dialect_evidence=resolution.match.evidence,
            supported_reasoning_levels=supported_reasoning_levels,
            reasoning_level=(
                override.reasoning_level
                if override and override.reasoning_level
                else ""
            ),
            reasoning_effort_map=(
                override.reasoning_effort_map
                if override is not None and override.reasoning_effort_map
                else {}
            ),
            effective_reasoning_effort_map=detected_reasoning_map,
            thinking_off_mode=(
                override.thinking_off_mode
                if override is not None and override.thinking_off_mode
                else ""
            ),
            effective_thinking_off_mode=_as_off_mode(
                override.thinking_off_mode if override is not None else None
            )
            or resolution.compat.off_mode,
            supports_developer_role=(
                override.supports_developer_role
                if override is not None and override.supports_developer_role is not None
                else resolution.compat.supports_developer_role
            ),
            supports_reasoning_effort=(
                override.supports_reasoning_effort
                if override is not None
                and override.supports_reasoning_effort is not None
                else any(value is not None for value in detected_reasoning_map.values())
            ),
            supports_stream_usage=(
                override.supports_stream_usage
                if override is not None and override.supports_stream_usage is not None
                else resolution.compat.supports_stream_usage
            ),
            max_tokens=override.max_tokens if override else None,
            max_tokens_field=(
                override.max_tokens_field
                if override and override.max_tokens_field
                else ""
            ),
            effective_max_tokens_field=resolution.compat.max_tokens_field,
            temperature=override.temperature if override else None,
            top_p=override.top_p if override else None,
            send_tool_choice=override.send_tool_choice if override else None,
            tool_choice=(
                override.tool_choice if override and override.tool_choice else "omit"
            ),
            extra_body=override.extra_body if override else None,
            probed_at=override.probed_at if override else None,
            probe_summary=override.probe_summary if override else None,
        ),
        source=item.source,
        overridden=item.overridden,
    )


def _collection_response(
    settings: RuntimeModelSettings,
    catalog: EffectiveModelCatalog,
    *,
    source: str,
) -> ModelConfigCollectionResponse:
    default_model, default_source = resolve_platform_default(settings, catalog)
    aliases = parse_model_aliases()
    model_counts: dict[str, int] = {}
    for item in catalog.models:
        model_counts[item.provider_id] = model_counts.get(item.provider_id, 0) + 1
    return ModelConfigCollectionResponse(
        service=_service_response(settings.service_config, settings.auth_mode),
        providers=[
            ProviderConfigResponse(
                id=provider.id,
                name=provider.name,
                service=_service_response(provider.service_config, provider.auth_mode, provider.encrypted_api_key),
                enabled=provider.enabled,
                headers=provider.headers,
                model_count=model_counts.get(provider.id, 0),
                last_synced_at=provider.last_synced_at,
                last_sync_error=provider.last_sync_error,
            )
            for provider in settings.providers
        ],
        active_provider_id=settings.active_provider_id,
        items=[_entry_response(item, aliases, settings) for item in catalog.models],
        dialects=_dialect_options(),
        default_model_id=default_model,
        default_source=default_source,
        admin_default_model_id=settings.admin_default_model_id,
        admin_default_available=(
            (admin_item := catalog.get(settings.admin_default_model_id)) is not None
            and admin_item.chat_available
        ),
        source=source,
        catalog_incomplete=catalog.incomplete,
        catalog_stale=catalog.stale,
        provider_errors=catalog.provider_errors,
    )


def _current_settings(
    store: RuntimeModelSettingsStore,
    engine: Engine | None = None,
) -> RuntimeModelSettings:
    """The settings this store sees.

    The platform has a startup configuration to fall back to. A user does not:
    having saved nothing means owning no providers at all, and borrowing the
    platform's configuration would put its service in the user's list as if they
    had configured it.
    """
    if store.owner != PLATFORM_USER_ID and not store.has_saved_config():
        return _empty_model_settings()
    try:
        global_store = deps.get_runtime_model_config_store()
        same_store = global_store is store or (
            store.owner == PLATFORM_USER_ID and global_store.owner == PLATFORM_USER_ID
        )
        startup = (
            deps.get_startup_model_config()
            if same_store
            else engine._config
            if engine is not None
            else EngineConfig()
        )
    except AssertionError:
        startup = engine._config if engine is not None else EngineConfig()
    settings = store.load_settings(startup)
    if store.owner != PLATFORM_USER_ID:
        settings = replace(settings, allow_no_providers=True)
        settings = _without_stale_placeholder(settings)
    return settings


def _without_stale_placeholder(settings: RuntimeModelSettings) -> RuntimeModelSettings:
    """Drop the empty stand-in an earlier build saved into user configurations.

    It was written next to the user's first real provider. New configurations no
    longer contain it, but the records already on disk do.
    """
    kept = tuple(
        item
        for item in settings.providers
        if item.service_config.base_url.strip() or len(settings.providers) == 1
    )
    if len(kept) == len(settings.providers):
        return settings
    active = next(
        (item for item in kept if item.id == settings.active_provider_id),
        kept[0] if kept else None,
    )
    if active is None:
        return _empty_model_settings()
    return replace(
        settings,
        providers=kept,
        active_provider_id=active.id,
        service_config=active.service_config,
        auth_mode=active.auth_mode,
        model_overrides=tuple(
            item for item in settings.model_overrides
            if item.provider_id in {p.id for p in kept}
        ),
    )


def _ensure_unique_override(settings: RuntimeModelSettings, model: str) -> None:
    if settings.get_override(model) is not None:
        raise HTTPException(status_code=409, detail=f"模型“{model}”已经有配置")


def _saved_key_for_base_url(config: EngineConfig, base_url: str) -> str:
    current_url = config.base_url.strip().rstrip("/")
    submitted_url = base_url.strip().rstrip("/")
    return config.api_key if current_url == submitted_url else ""


def _model_override_from_body(
    body: ModelDetailsInput,
    *,
    current: RuntimeModelSettings,
    catalog_service: ModelCatalogService,
    config_id: str | None = None,
    provider_id: str | None = None,
    user_auth: tuple[str, dict[str, str]] | None = None,
    keep_explicit_capabilities: bool = False,
) -> RuntimeModelOverride:
    resolved_provider_id = provider_id or body.provider_id or current.active_provider_id
    resolved_config_id = config_id or make_model_config_id(
        resolved_provider_id, body.id
    )
    settings_without_model = replace(
        current,
        model_overrides=tuple(
            item
            for item in current.model_overrides
            if item.route_id != resolved_config_id
        ),
    )
    gateway_item = catalog_service.get(
        settings_without_model,
        user_auth=user_auth,
        refresh_provider_ids={resolved_provider_id},
    ).get(resolved_config_id)
    custom = gateway_item is None
    if custom and body.context_window is None:
        raise HTTPException(
            status_code=422,
            detail="新增模型必须填写上下文上限",
        )
    existing = current.get_override(resolved_config_id)
    availability = (
        existing.chat_availability
        if existing is not None
        else gateway_item.chat_availability
        if gateway_item is not None
        else "unknown"
    )
    if body.enabled and availability == "unhealthy":
        availability = "unknown"
    enabled = body.enabled and availability != "unsupported"
    manually_disabled = existing is not None and existing.enabled and not body.enabled
    return RuntimeModelOverride(
        model_id=body.id,
        config_id=resolved_config_id,
        provider_id=resolved_provider_id,
        display_name=body.display_name.strip(),
        enabled=enabled,
        chat_availability=availability,
        chat_availability_reason=(
            existing.chat_availability_reason if existing else ""
        ),
        disabled_by=(
            "admin"
            if manually_disabled
            else None
            if enabled
            else existing.disabled_by
            if existing
            else "system"
            if availability == "unsupported"
            else None
        ),
        disabled_reason=(
            "管理员已停用"
            if manually_disabled
            else ""
            if enabled
            else existing.disabled_reason
            if existing
            else gateway_item.disabled_reason
            if gateway_item is not None
            else ""
        ),
        disabled_at=(
            datetime.now(timezone.utc).isoformat()
            if manually_disabled
            else None
            if enabled
            else existing.disabled_at
            if existing
            else None
        ),
        consecutive_chat_failures=(
            existing.consecutive_chat_failures if existing else 0
        ),
        last_probe_at=existing.last_probe_at if existing else None,
        context_window=(
            body.context_window
            if custom
            or (
                body.context_window is not None
                and body.context_window != gateway_item.context_window
            )
            else None
        ),
        supports_text=body.supports_text,
        supports_vision=(
            body.supports_vision
            if body.supports_vision is not None
            and (
                custom
                or keep_explicit_capabilities
                or body.supports_vision != gateway_item.supports_vision
            )
            else None
        ),
        supports_reasoning=body.supports_reasoning,
        reasoning_capability_probed=(
            body.reasoning_capability_probed
            if body.reasoning_capability_probed is not None
            else existing.reasoning_capability_probed
            if existing
            else False
        ),
        custom=custom,
        dialect=body.dialect or None,
        reasoning_level=body.reasoning_level or None,
        reasoning_effort_map=body.reasoning_effort_map or None,
        thinking_off_mode=body.thinking_off_mode or None,
        supports_developer_role=body.supports_developer_role,
        supports_reasoning_effort=body.supports_reasoning_effort,
        supports_stream_usage=body.supports_stream_usage,
        max_tokens=body.max_tokens,
        max_tokens_field=body.max_tokens_field or None,
        temperature=body.temperature,
        top_p=body.top_p,
        send_tool_choice=body.send_tool_choice,
        tool_choice=body.tool_choice or None,
        extra_body=body.extra_body or None,
        probed_at=existing.probed_at if existing else None,
        probe_summary=existing.probe_summary if existing else None,
    )


def _service_config_from_body(
    body: ModelServiceInput,
    *,
    base: EngineConfig,
) -> EngineConfig:
    api_key = (
        _saved_key_for_base_url(base, body.base_url)
        if body.api_key is None
        else body.api_key.strip()
    )
    return merge_model_config(
        base,
        {
            "base_url": body.base_url,
            "api_key": api_key,
            "thinking_request_format": body.thinking_request_format,
        },
    )


def _save_and_apply(
    settings: RuntimeModelSettings,
    *,
    store: RuntimeModelSettingsStore,
    engine: Engine,
    catalog_service: ModelCatalogService,
    user_auth: tuple[str, dict[str, str]] | None = None,
    register_provider_ids: set[str] | None = None,
    required_provider_ids: set[str] | None = None,
    allow_manual_catalog: bool = False,
) -> tuple[RuntimeModelSettings, EffectiveModelCatalog]:
    if store.owner != PLATFORM_USER_ID:
        # A user's provider must not replace the platform snapshot, and an
        # unreachable service is not a reason to reject the save: the models list
        # simply stays empty until the connection works.
        return _save_user_settings(
            settings,
            store=store,
            catalog_service=catalog_service,
            user_auth=user_auth,
        )
    clear_model_capability_overrides()
    refresh_provider_ids = (
        required_provider_ids
        if required_provider_ids is not None
        else register_provider_ids
    )
    catalog = catalog_service.get(
        settings,
        force_refresh=True,
        user_auth=user_auth,
        refresh_provider_ids=refresh_provider_ids,
    )
    failed_provider_ids = (
        catalog.unavailable_provider_ids & refresh_provider_ids
        if refresh_provider_ids is not None
        else frozenset()
    )
    if failed_provider_ids and not allow_manual_catalog:
        failures = []
        for provider_id in sorted(failed_provider_ids):
            provider = settings.get_provider(provider_id)
            name = provider.name if provider else provider_id
            reason = catalog.provider_errors.get(provider_id, "无法连接模型服务")
            failures.append(f"“{name}”：{reason}")
        raise HTTPException(
            status_code=422,
            detail="无法刷新模型列表：" + "；".join(failures),
        )
    new_catalog_items = [
        item
        for item in catalog.models
        if register_provider_ids is not None
        and item.provider_id in register_provider_ids
        and settings.get_override(item.id) is None
    ]
    if new_catalog_items:
        discovered_at = datetime.now(timezone.utc).isoformat()
        settings = replace(
            settings,
            model_overrides=(
                *settings.model_overrides,
                *(
                    RuntimeModelOverride(
                        model_id=item.wire_model,
                        config_id=item.id,
                        provider_id=item.provider_id,
                        enabled=False,
                        chat_availability=(
                            "unsupported"
                            if item.chat_availability == "unsupported"
                            else "unknown"
                        ),
                        chat_availability_reason=(
                            item.disabled_reason
                            if item.chat_availability == "unsupported"
                            else "等待自动检测"
                        ),
                        disabled_by=(
                            "system"
                            if item.chat_availability == "unsupported"
                            else None
                        ),
                        disabled_reason=(
                            item.disabled_reason
                            if item.chat_availability == "unsupported"
                            else ""
                        ),
                        disabled_at=(
                            discovered_at
                            if item.chat_availability == "unsupported"
                            else None
                        ),
                    )
                    for item in new_catalog_items
                ),
            ),
        )
        catalog = catalog_service.get(settings, user_auth=user_auth)
    default_model, _ = resolve_platform_default(settings, catalog)
    if not default_model:
        if allow_manual_catalog or (
            catalog.models and not any(item.chat_available for item in catalog.models)
        ):
            with config_apply_lock("model"):
                store.save_settings(settings)
            publish_reload("model")
            return settings, catalog
        raise HTTPException(
            status_code=422,
            detail="模型服务没有返回可用模型，请检查连接后重试",
        )
    with config_apply_lock("model"):
        apply_runtime_model_settings(engine, settings, catalog)
        store.save_settings(settings)
    publish_reload("model")
    return settings, catalog


def _empty_model_settings() -> RuntimeModelSettings:
    """A user who has configured nothing.

    No providers and no service address: the platform's startup configuration is
    not theirs, and representing the empty state with a stand-in provider made it
    appear in the list and get saved alongside the first real one.
    """
    blank = EngineConfig(base_url="", api_key="", model="")
    return RuntimeModelSettings(
        service_config=blank,
        auth_mode="none",
        providers=(),
        allow_no_providers=True,
    )


def _empty_collection_response() -> ModelConfigCollectionResponse:
    """The collection for a user who has no providers of their own.

    ``RuntimeModelSettings`` always carries at least one provider, so the empty
    case is rendered directly rather than through that type.
    """
    # ``EngineConfig()`` still reads BASE_URL from the environment, so the empty
    # state has to be built explicitly.
    blank = EngineConfig(base_url="", api_key="", model="")
    return ModelConfigCollectionResponse(
        service=_service_response(blank, "none"),
        providers=[],
        active_provider_id="default",
        items=[],
        dialects=_dialect_options(),
        default_model_id="",
        default_source="none",
        admin_default_model_id=None,
        admin_default_available=False,
        source="saved",
        catalog_incomplete=False,
        catalog_stale=False,
    )


# Storage budgets, not product rules. Defined here because the reused user
# handlers are the ones that enforce them.
MAX_USER_PROVIDERS = 8
MAX_USER_MODELS = 50


def _check_user_budget(
    store: RuntimeModelSettingsStore,
    *,
    providers: int = 0,
    models: int = 0,
) -> None:
    """Keep one caller's configuration from growing without bound.

    These are storage budgets, not product rules: the administrator surface has no
    limit, and a user is refused only when the stored record would get large
    enough to slow every read of their own configuration.
    """
    if store.owner == PLATFORM_USER_ID:
        return
    if providers > MAX_USER_PROVIDERS:
        raise HTTPException(
            status_code=422,
            detail=f"最多只能添加 {MAX_USER_PROVIDERS} 个模型服务，请先删除不再使用的",
        )
    if models > MAX_USER_MODELS:
        raise HTTPException(
            status_code=422,
            detail=f"最多只能添加 {MAX_USER_MODELS} 个模型，请先删除不再使用的",
        )


def _changed_image_targets(
    previous: RuntimeModelSettings,
    current: RuntimeModelSettings,
) -> set[tuple[str, str]]:
    """Endpoint+wire-model pairs whose image policy this save changed.

    The runtime text-only mark is keyed on exactly that pair, so it survives only
    when both the provider connection and the model's capability setting are
    unchanged. A changed key (credential rotation) counts as a connection change:
    the new credential may well allow images the old one was refused for.
    """
    old_providers = {provider.id: provider for provider in previous.providers}
    old_overrides = {override.route_id: override for override in previous.model_overrides}
    changed: set[tuple[str, str]] = set()
    for provider in current.providers:
        base_url = provider.service_config.base_url.strip()
        if not base_url:
            continue
        old_provider = old_providers.get(provider.id)
        connection_changed = old_provider is None or (
            old_provider.service_config.base_url.strip() != base_url
            or old_provider.auth_mode != provider.auth_mode
            or old_provider.headers != provider.headers
            or old_provider.encrypted_api_key != provider.encrypted_api_key
        )
        for override in current.model_overrides:
            if override.provider_id != provider.id:
                continue
            old_override = old_overrides.get(override.route_id)
            # A recreated model has no previous override but may still carry the
            # mark left by the deleted one, so a missing entry counts as changed.
            capability_changed = (
                old_override is None
                or old_override.supports_vision != override.supports_vision
            )
            if connection_changed or capability_changed:
                changed.add((base_url, override.model_id))
    # Deleted models keep their mark too; a later recreation under the same wire
    # name would otherwise inherit it (a new provider/override adds the pair above).
    remaining = {override.route_id for override in current.model_overrides}
    for old_override in previous.model_overrides:
        if old_override.route_id in remaining:
            continue
        old_provider = old_providers.get(old_override.provider_id)
        old_base_url = (
            old_provider.service_config.base_url.strip() if old_provider is not None else ""
        )
        if old_base_url:
            changed.add((old_base_url, old_override.model_id))
    return changed


def _save_user_settings(
    settings: RuntimeModelSettings,
    *,
    store: RuntimeModelSettingsStore,
    catalog_service: Any,
    user_auth: tuple[str, dict[str, str]] | None,
) -> tuple[RuntimeModelSettings, Any]:
    """Persist one user's providers without touching the process-wide engine.

    A user's service must never replace the platform provider snapshot, so this
    path deliberately skips ``apply_runtime_model_settings``. It also skips
    ``publish_reload``: that signal re-reads the platform configuration, which
    this write does not change.

    Unlike the platform surface there is no default model to resolve — a user's
    catalog only feeds their model picker — so an empty catalog is stored as-is
    and surfaces to the caller as an incomplete catalog.
    """
    if not settings.providers:
        # Nothing to save: a user with no providers has no configuration.
        store.clear()
        empty = _empty_model_settings()
        return empty, catalog_service.get(empty, user_auth=user_auth)
    newly_keyed = {p.id: p.service_config.api_key.strip() for p in settings.providers if p.service_config.api_key.strip()}
    if newly_keyed:
        settings = replace(
            settings,
            providers=tuple(
                replace(
                    p,
                    service_config=merge_model_config(p.service_config, {"api_key": ""}),
                    encrypted_api_key=personal_models.encrypt_key(store.owner, p.id, newly_keyed[p.id]),
                )
                if p.id in newly_keyed
                else p
                for p in settings.providers
            ),
            service_config=(
                merge_model_config(settings.service_config, {"api_key": ""})
                if settings.active_provider_id in newly_keyed
                else settings.service_config
            ),
        )
    # A rejected image leaves a text-only mark on the endpoint+model pair until a
    # process restart. Only a save that changes that pair's image policy or the
    # provider connection invalidates the observation; an unrelated rename or a
    # provider sync must keep a valid rejection, or every sync re-sends an image
    # the provider already refused.
    previous = store.load_settings(personal_service_baseline())
    stale_targets = _changed_image_targets(previous, settings)
    with config_apply_lock("model"):
        store.save_settings(settings)
    for base_url, model_id in sorted(stale_targets):
        clear_model_text_only_override(base_url, model_id)
    if stale_targets:
        # Each worker keeps its own epoch, so the Go runner's cache key differs per
        # worker. Clearing only the worker that served this save leaves the other
        # workers refusing images for the rest of the process lifetime.
        publish_reload(
            "vision",
            vision_targets=[
                VisionResetTarget(base_url=base_url, model=model_id)
                for base_url, model_id in sorted(stale_targets)
            ],
        )
    # The catalog cache keys on base_url and credential, not on the owner, so a
    # changed connection must drop this provider's snapshot explicitly.
    for provider in settings.providers:
        base_url = provider.service_config.base_url.strip()
        if base_url:
            catalog_service.invalidate(base_url)
    refreshed = catalog_service.get(settings, user_auth=user_auth)
    return settings, refreshed


def _draft_config(
    body: ModelProbeRequest,
    *,
    engine: Engine,
    store: RuntimeModelSettingsStore,
) -> EngineConfig:
    settings = _current_settings(store, engine)
    provider, wire_model = _model_target(settings, body.model_id)
    return merge_model_config(
        provider.service_config,
        {
            "model": wire_model,
        },
    )


def _model_target(
    settings: RuntimeModelSettings,
    config_id: str,
) -> tuple[RuntimeProviderSpec, str]:
    override = settings.get_override(config_id)
    if override is not None:
        provider_id, wire_model = override.provider_id, override.model_id
    elif "::" in config_id:
        provider_id, wire_model = config_id.split("::", 1)
    else:
        provider_id, wire_model = settings.active_provider_id, config_id
    provider = settings.get_provider(provider_id)
    if provider is None:
        raise HTTPException(status_code=404, detail="Provider 不存在")
    return provider, wire_model


def _draft_service_config(
    body: ModelCandidatesRequest,
    *,
    engine: Engine,
    store: RuntimeModelSettingsStore,
) -> EngineConfig:
    settings = _current_settings(store, engine)
    base = settings.service_config
    if body.provider_id:
        provider = settings.get_provider(body.provider_id)
        if provider is not None:
            base = provider.service_config
    return _service_config_from_body(
        body.service,
        base=base,
    )


@router.get("")
def read_model_configs(
    auth: AuthenticatedUser = Depends(get_model_config_auth),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelSettingsStore = Depends(get_model_config_store),
    catalog_service: ModelCatalogService = Depends(deps.get_model_catalog_service),
) -> ModelConfigCollectionResponse:
    if store.owner != PLATFORM_USER_ID and not store.has_saved_config():
        # Nothing saved means nothing to show. The platform's startup service is
        # not the user's, and presenting it would look like a model they can use.
        return _empty_collection_response()
    settings = _current_settings(store, engine)
    catalog = catalog_service.get(settings, user_auth=_user_catalog_auth(auth))
    source = "saved" if store.has_saved_config() else "startup"
    return _collection_response(settings, catalog, source=source)


def _provider_from_input(
    provider_id: str,
    body: ProviderConfigInput,
    *,
    base: EngineConfig,
    allow_missing_key: bool = False,
) -> RuntimeProviderSpec:
    if allow_missing_key:
        _validate_personal_input(body.service, body.proxy_url or "")
    service = _service_config_from_body(body.service, base=base)
    service = merge_model_config(
        service,
        {
            "api_key": service.api_key if body.service.auth_mode == "fixed_key" else "",
            "model_auth_mode": body.service.auth_mode,
        },
    )
    if (
        not allow_missing_key
        and body.service.auth_mode == "fixed_key"
        and not service.api_key.strip()
    ):
        raise HTTPException(status_code=422, detail="固定密钥模式必须填写 API Key")
    return RuntimeProviderSpec(
        id=provider_id,
        name=body.name,
        service_config=service,
        auth_mode=body.service.auth_mode,
        headers=dict(body.headers),
        enabled=body.enabled,
        proxy_url=body.proxy_url or "",
        verify_ssl=body.verify_ssl is not False,
        last_synced_at=datetime.now(timezone.utc).isoformat(),
    )


@router.post("/providers")
def create_provider_config(
    body: ProviderConfigInput,
    auth: AuthenticatedUser = Depends(get_model_config_auth),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelSettingsStore = Depends(get_model_config_store),
    catalog_service: ModelCatalogService = Depends(deps.get_model_catalog_service),
) -> ModelConfigCollectionResponse:
    current = _current_settings(store, engine)
    _check_user_budget(store, providers=len(current.providers) + 1)
    provider_id = f"provider-{uuid4().hex[:10]}"
    provider = _provider_from_input(
        provider_id,
        body,
        base=current.service_config,
        allow_missing_key=store.owner != PLATFORM_USER_ID,
    )
    updated = replace(
        current,
        providers=(*current.providers, provider),
        # A user starts with no providers at all, so this is the first one and
        # must also become the active service.
        active_provider_id=(
            provider_id if not current.active_provider_id else current.active_provider_id
        ),
        service_config=(
            provider.service_config if not current.active_provider_id else current.service_config
        ),
        auth_mode=provider.auth_mode if not current.active_provider_id else current.auth_mode,
    )
    if body.models:
        _check_user_budget(store, models=len(current.model_overrides) + len(body.models))
        for model in body.models:
            config_id = make_model_config_id(provider_id, model.id)
            _ensure_unique_override(updated, config_id)
            override = _model_override_from_body(
                model,
                current=updated,
                catalog_service=catalog_service,
                user_auth=_user_catalog_auth(auth),
                config_id=config_id,
                provider_id=provider_id,
                keep_explicit_capabilities=store.owner != PLATFORM_USER_ID,
            )
            updated = replace(updated, model_overrides=(*updated.model_overrides, override))
    updated, catalog = _save_and_apply(
        updated,
        store=store,
        engine=engine,
        catalog_service=catalog_service,
        user_auth=_user_catalog_auth(auth),
        register_provider_ids={provider_id},
        allow_manual_catalog=True,
    )
    return _collection_response(updated, catalog, source="saved")


@router.put("/providers/{provider_id}")
def update_provider_config(
    provider_id: str,
    body: ProviderConfigInput,
    auth: AuthenticatedUser = Depends(get_model_config_auth),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelSettingsStore = Depends(get_model_config_store),
    catalog_service: ModelCatalogService = Depends(deps.get_model_catalog_service),
) -> ModelConfigCollectionResponse:
    current = _current_settings(store, engine)
    existing = current.get_provider(provider_id)
    if existing is None:
        raise HTTPException(status_code=404, detail="Provider 不存在")
    provider = _provider_from_input(
        provider_id,
        body,
        base=existing.service_config,
        allow_missing_key=store.owner != PLATFORM_USER_ID,
    )
    provider = replace(
        provider,
        encrypted_api_key=existing.encrypted_api_key if provider.auth_mode == "fixed_key" else "",
        proxy_url=existing.proxy_url if body.proxy_url is None else provider.proxy_url,
        verify_ssl=existing.verify_ssl if body.verify_ssl is None else provider.verify_ssl,
    )
    updated = replace(
        current,
        service_config=(
            provider.service_config
            if provider_id == current.active_provider_id
            else current.service_config
        ),
        auth_mode=(
            provider.auth_mode
            if provider_id == current.active_provider_id
            else current.auth_mode
        ),
        service_overridden=(
            True
            if provider_id == current.active_provider_id
            else current.service_overridden
        ),
        providers=tuple(
            provider if item.id == provider_id else item for item in current.providers
        ),
    )
    updated, catalog = _save_and_apply(
        updated,
        store=store,
        engine=engine,
        catalog_service=catalog_service,
        user_auth=_user_catalog_auth(auth),
        register_provider_ids={provider_id},
        allow_manual_catalog=True,
    )
    return _collection_response(updated, catalog, source="saved")


@router.post("/providers/{provider_id}/sync")
def sync_provider_config(
    provider_id: str,
    auth: AuthenticatedUser = Depends(get_model_config_auth),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelSettingsStore = Depends(get_model_config_store),
    catalog_service: ModelCatalogService = Depends(deps.get_model_catalog_service),
) -> ModelConfigCollectionResponse:
    current = _current_settings(store, engine)
    if current.get_provider(provider_id) is None:
        raise HTTPException(status_code=404, detail="Provider 不存在")
    updated, catalog = _save_and_apply(
        current,
        store=store,
        engine=engine,
        catalog_service=catalog_service,
        user_auth=_user_catalog_auth(auth),
        register_provider_ids={provider_id},
    )
    return _collection_response(updated, catalog, source="saved")


@router.post("/providers/sync-all")
def sync_all_provider_configs(
    auth: AuthenticatedUser = Depends(get_model_config_auth),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelSettingsStore = Depends(get_model_config_store),
    catalog_service: ModelCatalogService = Depends(deps.get_model_catalog_service),
) -> ModelConfigCollectionResponse:
    current = _current_settings(store, engine)
    synced_at = datetime.now(timezone.utc).isoformat()
    updated = replace(
        current,
        providers=tuple(
            replace(provider, last_synced_at=synced_at, last_sync_error=None)
            for provider in current.providers
        ),
    )
    updated, catalog = _save_and_apply(
        updated,
        store=store,
        engine=engine,
        catalog_service=catalog_service,
        user_auth=_user_catalog_auth(auth),
        register_provider_ids={item.id for item in updated.providers},
    )
    return _collection_response(updated, catalog, source="saved")


@router.delete("/providers/{provider_id}")
def delete_provider_config(
    provider_id: str,
    auth: AuthenticatedUser = Depends(get_model_config_auth),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelSettingsStore = Depends(get_model_config_store),
    catalog_service: ModelCatalogService = Depends(deps.get_model_catalog_service),
) -> ModelConfigCollectionResponse:
    current = _current_settings(store, engine)
    if store.owner != PLATFORM_USER_ID and provider_id == DEFAULT_PROVIDER_ID:
        # "default" is the platform service's id. A user never owns it, so a
        # delete aimed at it comes from a client that rendered a placeholder.
        raise HTTPException(status_code=404, detail="Provider 不存在")
    if current.get_provider(provider_id) is None:
        raise HTTPException(status_code=404, detail="Provider 不存在")
    if any(
        item.provider_id == provider_id
        and item.route_id == current.admin_default_model_id
        for item in current.model_overrides
    ):
        raise HTTPException(status_code=422, detail="请先更换默认模型")

    remaining_providers = tuple(
        item for item in current.providers if item.id != provider_id
    )
    if not remaining_providers:
        if store.owner != PLATFORM_USER_ID:
            # A user has no platform service to fall back to: having no providers
            # simply means they use only the models the platform offers.
            store.clear()
            return _empty_collection_response()
        raise HTTPException(status_code=422, detail="至少需要保留一个 Provider")
    remaining_overrides = tuple(
        item for item in current.model_overrides if item.provider_id != provider_id
    )

    active_provider_id = current.active_provider_id
    service_config = current.service_config
    auth_mode = current.auth_mode
    if provider_id == current.active_provider_id:
        default_provider_id = next(
            (
                item.provider_id
                for item in remaining_overrides
                if item.route_id == current.admin_default_model_id
            ),
            None,
        )
        replacement = next(
            (item for item in remaining_providers if item.id == default_provider_id),
            next(
                (item for item in remaining_providers if item.enabled),
                remaining_providers[0],
            ),
        )
        active_provider_id = replacement.id
        service_config = replacement.service_config
        auth_mode = replacement.auth_mode

    updated = replace(
        current,
        service_config=service_config,
        auth_mode=auth_mode,
        active_provider_id=active_provider_id,
        providers=remaining_providers,
        model_overrides=remaining_overrides,
    )
    updated, catalog = _save_and_apply(
        updated,
        store=store,
        engine=engine,
        catalog_service=catalog_service,
        user_auth=_user_catalog_auth(auth),
    )
    return _collection_response(updated, catalog, source="saved")


@router.put("/service")
def update_model_service(
    body: ModelServiceInput,
    auth: AuthenticatedUser = Depends(get_model_config_auth),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelSettingsStore = Depends(get_model_config_store),
    catalog_service: ModelCatalogService = Depends(deps.get_model_catalog_service),
) -> ModelConfigCollectionResponse:
    current = _current_settings(store, engine)
    service_config = _service_config_from_body(body, base=current.service_config)
    service_config = merge_model_config(
        service_config,
        {
            "api_key": service_config.api_key if body.auth_mode == "fixed_key" else "",
            "model_auth_mode": body.auth_mode,
        },
    )
    if body.auth_mode == "fixed_key" and not service_config.api_key.strip():
        raise HTTPException(status_code=422, detail="固定密钥模式必须填写 API Key")
    updated = replace(
        current,
        service_config=service_config,
        auth_mode=body.auth_mode,
        service_overridden=True,
    )
    updated, catalog = _save_and_apply(
        updated,
        store=store,
        engine=engine,
        catalog_service=catalog_service,
        user_auth=_user_catalog_auth(auth),
        register_provider_ids={updated.active_provider_id},
    )
    return _collection_response(updated, catalog, source="saved")


@router.post("")
def create_model_config(
    body: ModelConfigInput,
    auth: AuthenticatedUser = Depends(get_model_config_auth),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelSettingsStore = Depends(get_model_config_store),
    catalog_service: ModelCatalogService = Depends(deps.get_model_catalog_service),
) -> ModelConfigCollectionResponse:
    current = _current_settings(store, engine)
    provider_id = body.model.provider_id or current.active_provider_id
    provider = current.get_provider(provider_id)
    if provider is None or not provider.service_config.base_url.strip():
        raise HTTPException(status_code=422, detail="请先保存 Provider 连接")
    config_id = make_model_config_id(provider_id, body.model.id)
    _check_user_budget(store, models=len(current.model_overrides) + 1)
    _ensure_unique_override(current, config_id)
    new_override = _model_override_from_body(
        body.model,
        current=current,
        catalog_service=catalog_service,
        user_auth=_user_catalog_auth(auth),
        config_id=config_id,
        provider_id=provider_id,
        keep_explicit_capabilities=store.owner != PLATFORM_USER_ID,
    )
    updated = replace(
        current,
        model_overrides=(*current.model_overrides, new_override),
    )
    updated, catalog = _save_and_apply(
        updated,
        store=store,
        engine=engine,
        catalog_service=catalog_service,
        user_auth=_user_catalog_auth(auth),
        required_provider_ids={provider_id},
        allow_manual_catalog=new_override.custom,
    )
    return _collection_response(updated, catalog, source="saved")


@router.put("/models/{model_id:path}")
def update_model_config(
    model_id: str,
    body: ModelConfigInput,
    auth: AuthenticatedUser = Depends(get_model_config_auth),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelSettingsStore = Depends(get_model_config_store),
    catalog_service: ModelCatalogService = Depends(deps.get_model_catalog_service),
) -> ModelConfigCollectionResponse:
    current = _current_settings(store, engine)
    existing = current.get_override(model_id)
    if existing is None:
        target_provider, _ = _model_target(current, model_id)
        existing_catalog = catalog_service.get(
            current,
            user_auth=_user_catalog_auth(auth),
            refresh_provider_ids={target_provider.id},
        )
        if existing_catalog.get(model_id) is None:
            raise HTTPException(status_code=404, detail="模型不存在")
        catalog_item = existing_catalog.get(model_id)
        assert catalog_item is not None
        existing = RuntimeModelOverride(
            model_id=catalog_item.wire_model,
            config_id=catalog_item.id,
            provider_id=catalog_item.provider_id,
        )
    provider = current.get_provider(existing.provider_id)
    if provider is None or not provider.service_config.base_url.strip():
        raise HTTPException(status_code=422, detail="请先保存 Provider 连接")
    if body.model.id != existing.model_id:
        raise HTTPException(status_code=422, detail="模型名称不能在编辑时修改")
    replacement = _model_override_from_body(
        body.model,
        current=current,
        catalog_service=catalog_service,
        user_auth=_user_catalog_auth(auth),
        config_id=existing.route_id,
        provider_id=existing.provider_id,
        keep_explicit_capabilities=store.owner != PLATFORM_USER_ID,
    )
    had_override = current.get_override(model_id) is not None
    updated = replace(
        current,
        model_overrides=(
            tuple(
                replacement if item.route_id == model_id else item
                for item in current.model_overrides
            )
            if had_override
            else (*current.model_overrides, replacement)
        ),
    )
    updated, catalog = _save_and_apply(
        updated,
        store=store,
        engine=engine,
        catalog_service=catalog_service,
        user_auth=_user_catalog_auth(auth),
        required_provider_ids={existing.provider_id},
    )
    return _collection_response(updated, catalog, source="saved")


@router.delete("/models/{model_id:path}")
def delete_model_config(
    model_id: str,
    auth: AuthenticatedUser = Depends(get_model_config_auth),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelSettingsStore = Depends(get_model_config_store),
    catalog_service: ModelCatalogService = Depends(deps.get_model_catalog_service),
) -> ModelConfigCollectionResponse:
    current = _current_settings(store, engine)
    if current.get_override(model_id) is None:
        raise HTTPException(status_code=404, detail="模型配置不存在")
    updated = replace(
        current,
        model_overrides=tuple(
            item for item in current.model_overrides if item.route_id != model_id
        ),
    )
    updated, catalog = _save_and_apply(
        updated,
        store=store,
        engine=engine,
        catalog_service=catalog_service,
        user_auth=_user_catalog_auth(auth),
    )
    return _collection_response(updated, catalog, source="saved")


@router.put("/default")
def set_default_model_config(
    body: ModelProbeRequest,
    auth: AuthenticatedUser = Depends(get_model_config_auth),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelSettingsStore = Depends(get_model_config_store),
    catalog_service: ModelCatalogService = Depends(deps.get_model_catalog_service),
) -> ModelConfigCollectionResponse:
    model_id = body.model_id
    current = _current_settings(store, engine)
    provider, _ = _model_target(current, model_id)
    selected = catalog_service.get(
        current,
        user_auth=_user_catalog_auth(auth),
        refresh_provider_ids={provider.id},
    ).get(model_id)
    if selected is None or not selected.chat_available:
        raise HTTPException(status_code=404, detail="模型不存在")
    updated = replace(
        current,
        admin_default_model_id=model_id,
    )
    updated, catalog = _save_and_apply(
        updated,
        store=store,
        engine=engine,
        catalog_service=catalog_service,
        user_auth=_user_catalog_auth(auth),
        required_provider_ids={provider.id},
    )
    return _collection_response(updated, catalog, source="saved")


@router.put("/default/reset")
def clear_default_model_config(
    auth: AuthenticatedUser = Depends(get_model_config_auth),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelSettingsStore = Depends(get_model_config_store),
    catalog_service: ModelCatalogService = Depends(deps.get_model_catalog_service),
) -> ModelConfigCollectionResponse:
    updated = replace(
        _current_settings(store, engine),
        admin_default_model_id=None,
    )
    updated, catalog = _save_and_apply(
        updated,
        store=store,
        engine=engine,
        catalog_service=catalog_service,
        user_auth=_user_catalog_auth(auth),
    )
    return _collection_response(updated, catalog, source="saved")


@router.post("/candidates")
def list_model_candidates(
    body: ModelCandidatesRequest,
    auth: AuthenticatedUser = Depends(get_model_config_auth),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelSettingsStore = Depends(get_model_config_store),
) -> ModelCandidatesResponse:
    if store.owner != PLATFORM_USER_ID:
        _validate_personal_input(body.service, body.proxy_url)
    config = _draft_service_config(body, engine=engine, store=store)
    errors: list[str] = []
    if store.owner == PLATFORM_USER_ID:
        api_key, headers = _catalog_auth(body.service.auth_mode, config, auth)
        capabilities = fetch_model_capabilities(
            base_url=config.base_url,
            api_key=api_key,
            timeout=10,
            errors=errors,
            extra_headers={**body.headers, **headers},
        )
    else:
        provider = _current_settings(store, engine).get_provider(body.provider_id)
        api_key = config.api_key
        if not api_key and provider and body.service.auth_mode == "fixed_key":
            if provider.service_config.base_url == config.base_url:
                api_key = personal_models.decrypt_key(store.owner, provider.id, provider.encrypted_api_key)
        with _personal_http(config.base_url, body.proxy_url, body.verify_ssl, timeout=10) as client:
            capabilities, error = read_model_capabilities(
                lambda: client.get(
                    endpoint(config.base_url, "/models"),
                    headers=merge_app_identity_headers(_personal_headers(body.headers, api_key)),
                ),
                auth_mode="personal_key",
            )
            if error:
                errors.append(error)
    if capabilities is None:
        raise HTTPException(
            status_code=422,
            detail=errors[0] if errors else "无法读取候选模型",
        )
    if not capabilities.ids:
        raise HTTPException(status_code=422, detail="模型服务没有返回可用的文本模型")
    return ModelCandidatesResponse(
        service_name=_service_name(config),
        models=capabilities.ids,
    )


def _validate_personal_input(service: ModelServiceInput, proxy: str) -> None:
    if service.auth_mode == "current_user":
        raise HTTPException(status_code=422, detail="个人模型不能使用平台访问令牌")
    try:
        validate_url(service.base_url)
        if proxy:
            validate_url(proxy)
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error


def _personal_http(base: str, proxy: str, verify: bool, *, timeout: float) -> httpx.Client:
    try:
        transport = sync_transport(base, proxy, get_ssl_verify() and verify)
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    return httpx.Client(transport=transport, trust_env=False, timeout=timeout)


def _personal_headers(headers: dict[str, str], api_key: str) -> dict[str, str]:
    result = {
        name: value
        for name, value in headers.items()
        if name.lower() not in {"x-user-id", "proxy-authorization"} and not name.lower().startswith("x-eval-")
    }
    if api_key:
        result.setdefault("Authorization", f"Bearer {api_key}")
    return result


@router.post("/detect-context-window")
def detect_context_window(
    body: ModelProbeRequest,
    auth: AuthenticatedUser = Depends(get_model_config_auth),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelSettingsStore = Depends(get_model_config_store),
) -> ContextWindowDetectionResponse:
    config = _draft_config(body, engine=engine, store=store)
    settings = _current_settings(store, engine)
    provider, _ = _model_target(settings, body.model_id)
    errors: list[str] = []
    if store.owner == PLATFORM_USER_ID:
        api_key, headers = _catalog_auth(provider.auth_mode, config, auth)
        capabilities = fetch_model_capabilities(
            base_url=config.base_url,
            api_key=api_key,
            timeout=10,
            errors=errors,
            extra_headers={**provider.headers, **headers},
        )
    else:
        api_key = personal_models.decrypt_key(store.owner, provider.id, provider.encrypted_api_key)
        with _personal_http(config.base_url, provider.proxy_url, provider.verify_ssl, timeout=10) as client:
            capabilities, error = read_model_capabilities(
                lambda: client.get(
                    endpoint(config.base_url, "/models"),
                    headers=merge_app_identity_headers(_personal_headers(provider.headers, api_key)),
                ),
                auth_mode="personal_key",
            )
            if error:
                errors.append(error)
    if capabilities is None:
        raise HTTPException(
            status_code=422,
            detail=errors[0] if errors else "无法读取模型服务的模型列表",
        )
    resolved_model = capabilities.resolve_model_id(config.model)
    if resolved_model is None:
        raise HTTPException(
            status_code=422, detail=f"模型服务未返回模型“{config.model}”"
        )
    context_window = capabilities.context_window(config.model)
    if context_window is None:
        raise HTTPException(
            status_code=422,
            detail=f"模型服务没有提供“{resolved_model}”的上下文上限",
        )
    return ContextWindowDetectionResponse(
        service_name=_service_name(config),
        model_id=resolved_model,
        context_window=context_window,
    )


@router.post("/test")
def test_model_config(
    body: ModelProbeRequest,
    auth: AuthenticatedUser = Depends(get_model_config_auth),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelSettingsStore = Depends(get_model_config_store),
) -> ModelConfigTestResponse:
    config = _draft_config(body, engine=engine, store=store)
    settings = _current_settings(store, engine)
    provider, _ = _model_target(settings, body.model_id)
    headers = {"Content-Type": "application/json"}
    headers.update(provider.headers)
    headers = merge_app_identity_headers(headers)
    personal = store.owner != PLATFORM_USER_ID
    if personal:
        key = personal_models.decrypt_key(store.owner, provider.id, provider.encrypted_api_key)
        headers = _personal_headers(headers, key)
    elif provider.auth_mode == "current_user":
        user_pat = deps.get_user_model_pat(auth.user_id)
        if not user_pat:
            raise HTTPException(
                status_code=422,
                detail="当前账号没有可用的访问令牌，请先在设置中生成访问令牌",
            )
        headers["Authorization"] = f"Bearer {user_pat}"
        headers["X-User-ID"] = auth.user_id
    elif provider.auth_mode == "fixed_key" and config.api_key:
        headers["Authorization"] = f"Bearer {config.api_key}"
    try:
        payload = {
            "model": config.model,
            "messages": [{"role": "user", "content": "只回复 OK"}],
            "stream": False,
        }
        if personal:
            with _personal_http(config.base_url, provider.proxy_url, provider.verify_ssl, timeout=30) as client:
                response = client.post(endpoint(config.base_url, "/chat/completions"), headers=headers, json=payload)
        else:
            response = httpx.post(
                f"{config.base_url.rstrip('/')}/chat/completions",
                headers=headers,
                json=payload,
                timeout=30,
                verify=get_ssl_verify(),
            )
    except httpx.TimeoutException as exc:
        raise HTTPException(status_code=422, detail="模型服务请求超时，请稍后重试") from exc
    except (httpx.RequestError, httpx.InvalidURL) as exc:
        raise HTTPException(
            status_code=422,
            detail="无法连接模型服务，请检查服务地址和网络",
        ) from exc
    auth_mode = "personal_key" if personal else provider.auth_mode
    if not 200 <= response.status_code < 300:
        raise HTTPException(
            status_code=422,
            detail=safe_http_error_message(response.status_code, response.text, auth_mode=auth_mode, model=config.model),
        )
    try:
        payload = response.json()
    except ValueError as exc:
        raise HTTPException(
            status_code=422, detail="模型服务返回了无法识别的结果"
        ) from exc
    if isinstance(payload, dict) and payload.get("error"):
        raise HTTPException(422, safe_http_error_message(response.status_code, payload, auth_mode=auth_mode))
    if not isinstance(payload, dict) or not isinstance(payload.get("choices"), list):
        raise HTTPException(status_code=422, detail="模型服务返回了不完整的对话结果")
    if not payload["choices"]:
        raise HTTPException(status_code=422, detail="模型服务没有返回对话结果")
    return ModelConfigTestResponse(
        ok=True,
        service_name=_service_name(config),
        model_id=config.model,
    )
