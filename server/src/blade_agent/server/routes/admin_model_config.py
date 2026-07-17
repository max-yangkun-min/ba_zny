"""Administrator-only model service and model configuration management."""

from __future__ import annotations

from typing import Annotated
from urllib.parse import urlsplit
from uuid import uuid4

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
    clear_model_capabilities_cache,
    fetch_model_capabilities,
)
from blade_agent.server import deps
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.runtime_model_config import (
    STARTUP_MODEL_CONFIG_ID,
    RuntimeModelConfigEntry,
    RuntimeModelConfigSet,
    RuntimeModelConfigStore,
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


class ModelDetailsResponse(BaseModel):
    id: str
    context_window: int
    supports_vision: bool


class ModelConfigResponse(BaseModel):
    id: str
    model: ModelDetailsResponse


class ModelConfigCollectionResponse(BaseModel):
    service: ModelServiceResponse
    items: list[ModelConfigResponse]
    default_config_id: str
    source: str


class ModelServiceInput(BaseModel):
    base_url: Annotated[str, Field(min_length=1, max_length=2_000)]
    api_key: Annotated[str | None, Field(max_length=8_000)] = None
    thinking_request_format: ThinkingRequestFormatSetting = "auto"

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
    context_window: Annotated[int, Field(ge=1, le=10_000_000)]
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


def _service_response(config: EngineConfig) -> ModelServiceResponse:
    compat = _compat(config)
    return ModelServiceResponse(
        name=PROVIDER_NAMES.get(compat.family, "自定义服务"),
        base_url=config.base_url,
        api_key_configured=bool(config.api_key),
        thinking_request_format=config.thinking_request_format,
        effective_thinking_request_format=compat.thinking_request_format,
    )


def _entry_response(entry: RuntimeModelConfigEntry) -> ModelConfigResponse:
    config = entry.config
    return ModelConfigResponse(
        id=entry.id,
        model=ModelDetailsResponse(
            id=config.model,
            context_window=config.context_window,
            supports_vision=config.supports_vision,
        ),
    )


def _collection_response(
    config_set: RuntimeModelConfigSet,
    *,
    source: str,
) -> ModelConfigCollectionResponse:
    return ModelConfigCollectionResponse(
        service=_service_response(config_set.service_config),
        items=[_entry_response(entry) for entry in config_set.entries],
        default_config_id=config_set.default_config_id,
        source=source,
    )


def _current_set(
    store: RuntimeModelConfigStore,
    engine: Engine,
) -> RuntimeModelConfigSet:
    return store.load(engine._config)


def _ensure_unique_model(
    config_set: RuntimeModelConfigSet,
    model: str,
    *,
    except_config_id: str | None = None,
) -> None:
    existing = config_set.get_by_model(model)
    if existing is not None and existing.id != except_config_id:
        raise HTTPException(status_code=409, detail=f"模型“{model}”已经有配置")


def _require_model_service(config_set: RuntimeModelConfigSet) -> None:
    if not config_set.service_config.base_url.strip():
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
    config_set: RuntimeModelConfigSet,
    *,
    store: RuntimeModelConfigStore,
    engine: Engine,
) -> None:
    clear_model_capabilities_cache()
    engine.apply_model_configs(
        tuple(entry.config for entry in config_set.entries),
        default_model=config_set.default_entry.config.model,
    )
    store.save(config_set)


def _draft_config(
    body: ModelProbeRequest,
    *,
    engine: Engine,
    store: RuntimeModelConfigStore,
) -> EngineConfig:
    config_set = _current_set(store, engine)
    return merge_model_config(
        config_set.service_config,
        {
            "model": body.model_id,
        },
    )


def _draft_service_config(
    body: ModelCandidatesRequest,
    *,
    engine: Engine,
    store: RuntimeModelConfigStore,
) -> EngineConfig:
    config_set = _current_set(store, engine)
    return _service_config_from_body(
        body.service,
        base=config_set.service_config,
    )


@router.get("")
def read_model_configs(
    _: AuthenticatedUser = Depends(_require_admin),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelConfigStore = Depends(deps.get_runtime_model_config_store),
) -> ModelConfigCollectionResponse:
    source = "saved" if store.has_saved_config() else "startup"
    return _collection_response(_current_set(store, engine), source=source)


@router.put("/service")
def update_model_service(
    body: ModelServiceInput,
    _: AuthenticatedUser = Depends(_require_admin),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelConfigStore = Depends(deps.get_runtime_model_config_store),
) -> ModelConfigCollectionResponse:
    current = _current_set(store, engine)
    service_config = _service_config_from_body(body, base=current.service_config)
    updated = RuntimeModelConfigSet(
        entries=tuple(
            RuntimeModelConfigEntry(
                entry.id,
                merge_model_config(
                    entry.config,
                    {
                        "base_url": service_config.base_url,
                        "api_key": service_config.api_key,
                        "thinking_request_format": service_config.thinking_request_format,
                    },
                ),
            )
            for entry in current.entries
        ),
        default_config_id=current.default_config_id,
        allow_empty_startup_model=True,
    )
    _save_and_apply(updated, store=store, engine=engine)
    return _collection_response(updated, source="saved")


@router.post("")
def create_model_config(
    body: ModelConfigInput,
    _: AuthenticatedUser = Depends(_require_admin),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelConfigStore = Depends(deps.get_runtime_model_config_store),
) -> ModelConfigCollectionResponse:
    current = _current_set(store, engine)
    _require_model_service(current)
    _ensure_unique_model(current, body.model.id)
    config = _model_config_from_body(body, base=current.service_config)
    new_entry = RuntimeModelConfigEntry(str(uuid4()), config)
    replace_empty_startup = (
        len(current.entries) == 1
        and current.entries[0].id == STARTUP_MODEL_CONFIG_ID
        and not current.entries[0].config.model.strip()
    )
    updated = RuntimeModelConfigSet(
        entries=(new_entry,)
        if replace_empty_startup
        else (*current.entries, new_entry),
        default_config_id=(
            new_entry.id if replace_empty_startup else current.default_config_id
        ),
    )
    _save_and_apply(updated, store=store, engine=engine)
    return _collection_response(updated, source="saved")


@router.put("/{config_id}")
def update_model_config(
    config_id: str,
    body: ModelConfigInput,
    _: AuthenticatedUser = Depends(_require_admin),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelConfigStore = Depends(deps.get_runtime_model_config_store),
) -> ModelConfigCollectionResponse:
    current = _current_set(store, engine)
    existing = current.get(config_id)
    if existing is None:
        raise HTTPException(status_code=404, detail="模型配置不存在")
    _require_model_service(current)
    _ensure_unique_model(current, body.model.id, except_config_id=config_id)
    config = _model_config_from_body(body, base=existing.config)
    updated = RuntimeModelConfigSet(
        entries=tuple(
            RuntimeModelConfigEntry(config_id, config)
            if entry.id == config_id
            else entry
            for entry in current.entries
        ),
        default_config_id=current.default_config_id,
    )
    _save_and_apply(updated, store=store, engine=engine)
    return _collection_response(updated, source="saved")


@router.delete("/{config_id}")
def delete_model_config(
    config_id: str,
    _: AuthenticatedUser = Depends(_require_admin),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelConfigStore = Depends(deps.get_runtime_model_config_store),
) -> ModelConfigCollectionResponse:
    current = _current_set(store, engine)
    if current.get(config_id) is None:
        raise HTTPException(status_code=404, detail="模型配置不存在")
    if len(current.entries) == 1:
        raise HTTPException(status_code=422, detail="至少需要保留一个模型配置")
    entries = tuple(entry for entry in current.entries if entry.id != config_id)
    default_config_id = current.default_config_id
    if default_config_id == config_id:
        default_config_id = entries[0].id
    updated = RuntimeModelConfigSet(
        entries=entries, default_config_id=default_config_id
    )
    _save_and_apply(updated, store=store, engine=engine)
    return _collection_response(updated, source="saved")


@router.put("/{config_id}/default")
def set_default_model_config(
    config_id: str,
    _: AuthenticatedUser = Depends(_require_admin),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelConfigStore = Depends(deps.get_runtime_model_config_store),
) -> ModelConfigCollectionResponse:
    current = _current_set(store, engine)
    if current.get(config_id) is None:
        raise HTTPException(status_code=404, detail="模型配置不存在")
    updated = RuntimeModelConfigSet(
        entries=current.entries,
        default_config_id=config_id,
    )
    _save_and_apply(updated, store=store, engine=engine)
    return _collection_response(updated, source="saved")


@router.post("/candidates")
def list_model_candidates(
    body: ModelCandidatesRequest,
    _: AuthenticatedUser = Depends(_require_admin),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelConfigStore = Depends(deps.get_runtime_model_config_store),
) -> ModelCandidatesResponse:
    config = _draft_service_config(body, engine=engine, store=store)
    capabilities = fetch_model_capabilities(
        base_url=config.base_url,
        api_key=config.api_key,
        timeout=10,
        force_refresh=True,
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
    _: AuthenticatedUser = Depends(_require_admin),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelConfigStore = Depends(deps.get_runtime_model_config_store),
) -> ContextWindowDetectionResponse:
    config = _draft_config(body, engine=engine, store=store)
    capabilities = fetch_model_capabilities(
        base_url=config.base_url,
        api_key=config.api_key,
        timeout=10,
        force_refresh=True,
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
    _: AuthenticatedUser = Depends(_require_admin),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelConfigStore = Depends(deps.get_runtime_model_config_store),
) -> ModelConfigTestResponse:
    config = _draft_config(body, engine=engine, store=store)
    headers = {"Content-Type": "application/json"}
    if config.api_key:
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
