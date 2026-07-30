"""Administrator-only model service and model configuration management."""

from __future__ import annotations

from dataclasses import replace
from typing import Annotated
from urllib.parse import urlsplit

import httpx
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, field_validator

from blade_agent.host import Engine
from blade_agent.host.llm.compat import (
    ThinkingRequestFormat,
    ThinkingRequestFormatSetting,
    resolve_compat,
)
from blade_agent.host.llm.config import EngineConfig, get_ssl_verify
from blade_agent.host.llm.model_capabilities import (
    clear_model_capability_overrides,
    fetch_model_capabilities,
)
from blade_agent.server import deps
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.model_catalog import (
    EffectiveModel,
    EffectiveModelCatalog,
    ModelCatalogService,
    resolve_platform_default,
)
from blade_agent.server.model_options import parse_model_aliases
from blade_agent.server.runtime_model_config import (
    ModelAuthMode,
    RuntimeModelOverride,
    RuntimeModelSettings,
    RuntimeModelSettingsStore,
    merge_model_config,
)

from .admin_env import _require_admin

router = APIRouter(prefix="/api/admin/model-config", tags=["admin-model-config"])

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
    auth_mode: ModelAuthMode


class ModelDetailsResponse(BaseModel):
    id: str
    label: str
    context_window: int
    supports_vision: bool


class ModelConfigResponse(BaseModel):
    id: str
    model: ModelDetailsResponse
    source: str
    overridden: bool = False


class ModelConfigCollectionResponse(BaseModel):
    service: ModelServiceResponse
    items: list[ModelConfigResponse]
    default_model_id: str
    default_source: str
    admin_default_model_id: str | None = None
    admin_default_available: bool = False
    source: str
    catalog_incomplete: bool = False
    catalog_stale: bool = False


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


class ModelDetailsInput(BaseModel):
    id: Annotated[str, Field(min_length=1, max_length=300)]
    context_window: Annotated[int | None, Field(ge=1, le=10_000_000)] = None
    supports_vision: bool = True

    @field_validator("id")
    @classmethod
    def validate_id(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("模型名称不能为空")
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


def _compat(config: EngineConfig):
    return resolve_compat(
        config.model,
        config.base_url,
        config.llm_backend,
        thinking_request_format=config.thinking_request_format,
    )


def _service_name(config: EngineConfig) -> str:
    return PROVIDER_NAMES.get(_compat(config).family, "自定义服务")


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


def _service_response(
    config: EngineConfig,
    auth_mode: ModelAuthMode,
) -> ModelServiceResponse:
    compat = _compat(config)
    return ModelServiceResponse(
        name=PROVIDER_NAMES.get(compat.family, "自定义服务"),
        base_url=config.base_url,
        api_key_configured=bool(config.api_key),
        thinking_request_format=config.thinking_request_format,
        effective_thinking_request_format=compat.thinking_request_format,
        auth_mode=auth_mode,
    )


def _entry_response(item: EffectiveModel, aliases: dict[str, str]) -> ModelConfigResponse:
    return ModelConfigResponse(
        id=item.id,
        model=ModelDetailsResponse(
            id=item.id,
            label=aliases.get(item.id, item.id),
            context_window=item.context_window,
            supports_vision=item.supports_vision,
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
    return ModelConfigCollectionResponse(
        service=_service_response(settings.service_config, settings.auth_mode),
        items=[_entry_response(item, aliases) for item in catalog.models],
        default_model_id=default_model,
        default_source=default_source,
        admin_default_model_id=settings.admin_default_model_id,
        admin_default_available=(
            catalog.get(settings.admin_default_model_id) is not None
        ),
        source=source,
        catalog_incomplete=catalog.incomplete,
        catalog_stale=catalog.stale,
    )


def _current_settings(
    store: RuntimeModelSettingsStore,
    engine: Engine | None = None,
) -> RuntimeModelSettings:
    try:
        global_store = deps.get_runtime_model_config_store()
        startup = (
            deps.get_startup_model_config()
            if global_store is store
            else engine._config
            if engine is not None
            else EngineConfig()
        )
    except AssertionError:
        startup = engine._config if engine is not None else EngineConfig()
    return store.load_settings(startup)


def _ensure_unique_override(settings: RuntimeModelSettings, model: str) -> None:
    if settings.get_override(model) is not None:
        raise HTTPException(status_code=409, detail=f"模型“{model}”已经有配置")


def _require_model_service(settings: RuntimeModelSettings) -> None:
    if not settings.service_config.base_url.strip():
        raise HTTPException(status_code=422, detail="请先保存模型服务连接")


def _saved_key_for_base_url(config: EngineConfig, base_url: str) -> str:
    current_url = config.base_url.strip().rstrip("/")
    submitted_url = base_url.strip().rstrip("/")
    return config.api_key if current_url == submitted_url else ""


def _model_config_from_body(
    body: ModelConfigInput,
    *,
    base: EngineConfig,
) -> EngineConfig:
    return merge_model_config(
        base,
        {
            "model": body.model.id,
            "context_window": body.model.context_window,
            "supports_vision": body.model.supports_vision,
        },
    )


def _model_override_from_body(
    body: ModelDetailsInput,
    *,
    current: RuntimeModelSettings,
    catalog_service: ModelCatalogService,
) -> RuntimeModelOverride:
    settings_without_model = replace(
        current,
        model_overrides=tuple(
            item for item in current.model_overrides if item.model_id != body.id
        ),
    )
    gateway_item = catalog_service.get(settings_without_model).get(body.id)
    custom = gateway_item is None
    if custom and body.context_window is None:
        raise HTTPException(
            status_code=422,
            detail="新增模型必须填写上下文上限",
        )
    return RuntimeModelOverride(
        model_id=body.id,
        context_window=(
            body.context_window
            if custom
            or (
                body.context_window is not None
                and body.context_window != gateway_item.context_window
            )
            else None
        ),
        supports_vision=(
            body.supports_vision
            if custom or body.supports_vision != gateway_item.supports_vision
            else None
        ),
        custom=custom,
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
) -> tuple[RuntimeModelSettings, EffectiveModelCatalog]:
    clear_model_capability_overrides()
    catalog = catalog_service.get(settings, force_refresh=True)
    if catalog.stale or catalog.incomplete:
        raise HTTPException(
            status_code=422,
            detail="无法使用当前连接刷新模型列表，请检查模型服务配置后重试",
        )
    default_model, _ = resolve_platform_default(settings, catalog)
    if not default_model:
        raise HTTPException(
            status_code=422,
            detail="模型服务没有返回可用模型，请检查连接后重试",
        )
    configs_by_model: dict[str, EngineConfig] = {}
    for item in settings.model_overrides:
        catalog_item = catalog.get(item.model_id)
        if catalog_item is None:
            continue
        configs_by_model[item.model_id] = merge_model_config(
            settings.service_config,
            {
                "model": item.model_id,
                "context_window": catalog_item.context_window,
                "supports_vision": catalog_item.supports_vision,
                # 所有 per-model 配置携带同一个服务级基线：默认模型自身有
                # 覆盖时走本分支，基线不能落回该模型的覆盖结论
                "vision_baseline": settings.service_config.supports_vision,
            },
        )
    default_item = catalog.get(default_model)
    configs_by_model.setdefault(
        default_model,
        merge_model_config(
            settings.service_config,
            {
                "model": default_model,
                "context_window": (
                    default_item.context_window
                    if default_item is not None and default_item.context_window > 0
                    else settings.service_config.context_window
                ),
                "supports_vision": (
                    default_item.supports_vision
                    if default_item is not None
                    else settings.service_config.supports_vision
                ),
                # 合并前的服务级默认，供引擎回退基线随配置一起刷新
                "vision_baseline": settings.service_config.supports_vision,
            },
        ),
    )
    engine.apply_model_configs(
        tuple(configs_by_model.values()),
        default_model=default_model,
    )
    engine.apply_discovered_model_capabilities(catalog.as_extracted_models())
    store.save_settings(settings)
    return settings, catalog


def _draft_config(
    body: ModelProbeRequest,
    *,
    engine: Engine,
    store: RuntimeModelSettingsStore,
) -> EngineConfig:
    settings = _current_settings(store, engine)
    return merge_model_config(
        settings.service_config,
        {
            "model": body.model_id,
        },
    )


def _draft_service_config(
    body: ModelCandidatesRequest,
    *,
    engine: Engine,
    store: RuntimeModelSettingsStore,
) -> EngineConfig:
    settings = _current_settings(store, engine)
    return _service_config_from_body(
        body.service,
        base=settings.service_config,
    )


@router.get("")
def read_model_configs(
    _: AuthenticatedUser = Depends(_require_admin),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelSettingsStore = Depends(deps.get_runtime_model_config_store),
    catalog_service: ModelCatalogService = Depends(deps.get_model_catalog_service),
) -> ModelConfigCollectionResponse:
    settings = _current_settings(store, engine)
    catalog = catalog_service.get(settings)
    source = "saved" if store.has_saved_config() else "startup"
    return _collection_response(settings, catalog, source=source)


@router.put("/service")
def update_model_service(
    body: ModelServiceInput,
    _: AuthenticatedUser = Depends(_require_admin),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelSettingsStore = Depends(deps.get_runtime_model_config_store),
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
        updated, store=store, engine=engine, catalog_service=catalog_service
    )
    return _collection_response(updated, catalog, source="saved")


@router.post("")
def create_model_config(
    body: ModelConfigInput,
    _: AuthenticatedUser = Depends(_require_admin),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelSettingsStore = Depends(deps.get_runtime_model_config_store),
    catalog_service: ModelCatalogService = Depends(deps.get_model_catalog_service),
) -> ModelConfigCollectionResponse:
    current = _current_settings(store, engine)
    _require_model_service(current)
    _ensure_unique_override(current, body.model.id)
    new_override = _model_override_from_body(
        body.model,
        current=current,
        catalog_service=catalog_service,
    )
    updated = replace(
        current,
        model_overrides=(*current.model_overrides, new_override),
    )
    updated, catalog = _save_and_apply(
        updated, store=store, engine=engine, catalog_service=catalog_service
    )
    return _collection_response(updated, catalog, source="saved")


@router.put("/models/{model_id:path}")
def update_model_config(
    model_id: str,
    body: ModelConfigInput,
    _: AuthenticatedUser = Depends(_require_admin),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelSettingsStore = Depends(deps.get_runtime_model_config_store),
    catalog_service: ModelCatalogService = Depends(deps.get_model_catalog_service),
) -> ModelConfigCollectionResponse:
    current = _current_settings(store, engine)
    existing = current.get_override(model_id)
    if existing is None:
        existing_catalog = catalog_service.get(current)
        if existing_catalog.get(model_id) is None:
            raise HTTPException(status_code=404, detail="模型不存在")
        existing = RuntimeModelOverride(model_id=model_id)
    _require_model_service(current)
    if body.model.id != model_id:
        raise HTTPException(status_code=422, detail="模型名称不能在编辑时修改")
    replacement = _model_override_from_body(
        body.model,
        current=current,
        catalog_service=catalog_service,
    )
    had_override = current.get_override(model_id) is not None
    updated = replace(
        current,
        model_overrides=(
            tuple(
                replacement if item.model_id == model_id else item
                for item in current.model_overrides
            )
            if had_override
            else (*current.model_overrides, replacement)
        ),
    )
    updated, catalog = _save_and_apply(
        updated, store=store, engine=engine, catalog_service=catalog_service
    )
    return _collection_response(updated, catalog, source="saved")


@router.delete("/models/{model_id:path}")
def delete_model_config(
    model_id: str,
    _: AuthenticatedUser = Depends(_require_admin),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelSettingsStore = Depends(deps.get_runtime_model_config_store),
    catalog_service: ModelCatalogService = Depends(deps.get_model_catalog_service),
) -> ModelConfigCollectionResponse:
    current = _current_settings(store, engine)
    if current.get_override(model_id) is None:
        raise HTTPException(status_code=404, detail="模型配置不存在")
    updated = replace(
        current,
        model_overrides=tuple(
            item for item in current.model_overrides if item.model_id != model_id
        ),
    )
    updated, catalog = _save_and_apply(
        updated, store=store, engine=engine, catalog_service=catalog_service
    )
    return _collection_response(updated, catalog, source="saved")


@router.put("/default")
def set_default_model_config(
    body: ModelProbeRequest,
    _: AuthenticatedUser = Depends(_require_admin),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelSettingsStore = Depends(deps.get_runtime_model_config_store),
    catalog_service: ModelCatalogService = Depends(deps.get_model_catalog_service),
) -> ModelConfigCollectionResponse:
    model_id = body.model_id
    current = _current_settings(store, engine)
    if catalog_service.get(current).get(model_id) is None:
        raise HTTPException(status_code=404, detail="模型不存在")
    updated = replace(
        current,
        admin_default_model_id=model_id,
    )
    updated, catalog = _save_and_apply(
        updated, store=store, engine=engine, catalog_service=catalog_service
    )
    return _collection_response(updated, catalog, source="saved")


@router.put("/default/reset")
def clear_default_model_config(
    _: AuthenticatedUser = Depends(_require_admin),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelSettingsStore = Depends(deps.get_runtime_model_config_store),
    catalog_service: ModelCatalogService = Depends(deps.get_model_catalog_service),
) -> ModelConfigCollectionResponse:
    updated = replace(
        _current_settings(store, engine),
        admin_default_model_id=None,
    )
    updated, catalog = _save_and_apply(
        updated, store=store, engine=engine, catalog_service=catalog_service
    )
    return _collection_response(updated, catalog, source="saved")


@router.post("/candidates")
def list_model_candidates(
    body: ModelCandidatesRequest,
    auth: AuthenticatedUser = Depends(_require_admin),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelSettingsStore = Depends(deps.get_runtime_model_config_store),
) -> ModelCandidatesResponse:
    config = _draft_service_config(body, engine=engine, store=store)
    api_key, headers = _catalog_auth(body.service.auth_mode, config, auth)
    capabilities = fetch_model_capabilities(
        base_url=config.base_url,
        api_key=api_key,
        timeout=10,
        extra_headers=headers,
    )
    if capabilities is None:
        raise HTTPException(
            status_code=422,
            detail="无法读取候选模型，请检查服务地址、网络和 API Key",
        )
    if not capabilities.ids:
        raise HTTPException(status_code=422, detail="模型服务没有返回可用的文本模型")
    return ModelCandidatesResponse(
        service_name=_service_name(config),
        models=capabilities.ids,
    )


@router.post("/detect-context-window")
def detect_context_window(
    body: ModelProbeRequest,
    auth: AuthenticatedUser = Depends(_require_admin),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelSettingsStore = Depends(deps.get_runtime_model_config_store),
) -> ContextWindowDetectionResponse:
    config = _draft_config(body, engine=engine, store=store)
    settings = _current_settings(store, engine)
    api_key, headers = _catalog_auth(settings.auth_mode, config, auth)
    capabilities = fetch_model_capabilities(
        base_url=config.base_url,
        api_key=api_key,
        timeout=10,
        extra_headers=headers,
    )
    if capabilities is None:
        raise HTTPException(
            status_code=422,
            detail="无法读取模型服务的模型列表，请检查服务地址、网络和 API Key",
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
    auth: AuthenticatedUser = Depends(_require_admin),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelSettingsStore = Depends(deps.get_runtime_model_config_store),
) -> ModelConfigTestResponse:
    config = _draft_config(body, engine=engine, store=store)
    settings = _current_settings(store, engine)
    headers = {"Content-Type": "application/json"}
    if settings.auth_mode == "current_user":
        user_pat = deps.get_user_model_pat(auth.user_id)
        if not user_pat:
            raise HTTPException(
                status_code=422,
                detail="当前账号没有可用的访问令牌，请先在设置中生成访问令牌",
            )
        headers["Authorization"] = f"Bearer {user_pat}"
        headers["X-User-ID"] = auth.user_id
    elif settings.auth_mode == "fixed_key" and config.api_key:
        headers["Authorization"] = f"Bearer {config.api_key}"
    try:
        response = httpx.post(
            f"{config.base_url.rstrip('/')}/chat/completions",
            headers=headers,
            json={
                "model": config.model,
                "messages": [{"role": "user", "content": "只回复 OK"}],
                "stream": False,
            },
            timeout=30,
            verify=get_ssl_verify(),
        )
    except httpx.RequestError as exc:
        raise HTTPException(
            status_code=422,
            detail="无法连接模型服务，请检查服务地址和网络",
        ) from exc
    if response.status_code in {401, 403}:
        raise HTTPException(status_code=422, detail="认证失败，请检查 API Key")
    if response.status_code == 404:
        raise HTTPException(status_code=422, detail="未找到对话接口或指定模型")
    if response.status_code < 200 or response.status_code >= 300:
        raise HTTPException(
            status_code=422,
            detail=f"模型服务测试失败（HTTP {response.status_code}）",
        )
    try:
        payload = response.json()
    except ValueError as exc:
        raise HTTPException(
            status_code=422, detail="模型服务返回了无法识别的结果"
        ) from exc
    if not isinstance(payload, dict) or not isinstance(payload.get("choices"), list):
        raise HTTPException(status_code=422, detail="模型服务返回了不完整的对话结果")
    if not payload["choices"]:
        raise HTTPException(status_code=422, detail="模型服务没有返回对话结果")
    return ModelConfigTestResponse(
        ok=True,
        service_name=_service_name(config),
        model_id=config.model,
    )
