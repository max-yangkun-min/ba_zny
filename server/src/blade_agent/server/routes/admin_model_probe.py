"""Administrator-only automatic model capability probing.

The report is advisory: probes can misjudge, so nothing is applied until an
administrator confirms it. Everything here is admin-only and never surfaces in
the chat interface.
"""

from __future__ import annotations

import asyncio
from dataclasses import replace
from datetime import datetime, timezone
from typing import Annotated, Any, Literal
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, field_validator
from pydantic import ValidationError as PydanticValidationError

from blade_agent.host import Engine
from blade_agent.host.llm.client import (
    _build_request_kwargs,
    _resolve_dialect_for,
    _reasoning_decision,
)
from blade_agent.host.llm.messages import prepare_messages_for_request
from blade_agent.host.llm.probes import ModelProbeRunner
from blade_agent.host.llm.repair import Repair
from blade_agent.server import deps
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.model_catalog import ModelCatalogService
from blade_agent.server.runtime_model_config import (
    MODEL_REQUEST_FIELDS,
    RuntimeModelOverride,
    RuntimeModelSettings,
    RuntimeModelSettingsStore,
    merge_model_config,
)

from .admin_env import _require_admin
from .admin_model_config import (
    ModelConfigCollectionResponse,
    _catalog_auth,
    _collection_response,
    _current_settings,
    _model_target,
    _save_and_apply,
    _user_catalog_auth,
)

router = APIRouter(prefix="/api/admin/model-config", tags=["admin-model-config"])


class ProbeSuiteRequest(BaseModel):
    model_id: Annotated[str, Field(min_length=1, max_length=300)]

    @field_validator("model_id")
    @classmethod
    def validate_model_id(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("模型名称不能为空")
        return value


class ProbeApplyRequest(BaseModel):
    model_id: Annotated[str, Field(min_length=1, max_length=300)]
    dialect: str = ""
    max_tokens_field: str = ""
    send_tool_choice: bool | None = None
    supports_text: bool | None = None
    supports_vision: bool | None = None
    supports_reasoning: bool | None = None
    supports_stream_usage: bool | None = None
    reasoning_effort_map: dict[str, str | None] | None = None
    # 探测出服务端强制思考时由建议带上，使结论能落库并在请求编译时生效。
    thinking_off_mode: str = ""
    chat_availability: Literal["available", "unsupported", "unhealthy"] | None = None
    summary: Annotated[str, Field(max_length=500)] = ""


class ProbeSuiteResponse(BaseModel):
    model: str
    base_url: str
    strict_backend: bool | None
    results: list[dict[str, Any]]
    suggested_config: dict[str, Any]
    warnings: list[str]
    suggested_dialect: str
    # 探测用哪个身份发出的，仅作事实说明。方言是"服务 + 模型"的 wire format 属性，
    # 与调用者身份无关，因此结论对所有用户一致。
    credential: str


CREDENTIAL_LABELS: dict[str, str] = {
    "fixed_key": "平台固定密钥",
    "current_user": "当前管理员的访问令牌",
    "none": "不携带凭据",
}


class ProbeRunResponse(BaseModel):
    id: str
    model_id: str
    status: str
    current_step: int = 0
    total_steps: int = 9
    current_title: str = "准备检测"
    completed_results: list[dict[str, Any]] = Field(default_factory=list)
    report: ProbeSuiteResponse | None = None
    error: str | None = None
    credential: str


class _ProbeRun:
    def __init__(self, *, run_id: str, user_id: str, model_id: str, credential: str):
        self.id = run_id
        self.user_id = user_id
        self.model_id = model_id
        self.credential = credential
        self.status = "queued"
        self.current_step = 0
        self.total_steps = 9
        self.current_title = "准备检测"
        self.completed_results: list[dict[str, Any]] = []
        self.report: ProbeSuiteResponse | None = None
        self.error: str | None = None

    def response(self) -> ProbeRunResponse:
        return ProbeRunResponse(
            id=self.id,
            model_id=self.model_id,
            status=self.status,
            current_step=self.current_step,
            total_steps=self.total_steps,
            current_title=self.current_title,
            completed_results=list(self.completed_results),
            report=self.report,
            error=self.error,
            credential=self.credential,
        )


_PROBE_RUNS: dict[str, _ProbeRun] = {}
_PROBE_TASKS: dict[str, asyncio.Task[None]] = {}


def _probe_auth(
    settings: RuntimeModelSettings,
    auth: AuthenticatedUser,
    provider_id: str | None = None,
) -> tuple[str, dict[str, str]]:
    provider = settings.get_provider(provider_id)
    if provider is None:
        raise HTTPException(status_code=404, detail="Provider 不存在")
    api_key, headers = _catalog_auth(provider.auth_mode, provider.service_config, auth)
    return api_key, {**provider.headers, **headers}


def _probe_target(settings: RuntimeModelSettings, config_id: str):
    override = settings.get_override(config_id)
    if override is not None:
        provider_id = override.provider_id
        model_id = override.model_id
    elif "::" in config_id:
        provider_id, model_id = config_id.split("::", 1)
    else:
        provider_id = settings.active_provider_id
        model_id = config_id
    provider = settings.get_provider(provider_id)
    if provider is None:
        raise HTTPException(status_code=404, detail="Provider 不存在")
    return provider, model_id, override


async def _execute_probe_run(
    run: _ProbeRun,
    runner: ModelProbeRunner,
    credential: str,
) -> None:
    run.status = "running"
    try:
        report = await runner.run()
        report_payload = report.as_dict()
        report_payload["model"] = run.model_id
        run.report = ProbeSuiteResponse(
            **report_payload,
            credential=credential,
        )
        run.status = "completed"
    except Exception as exc:
        run.status = "failed"
        run.error = str(exc) or "自动检测失败"
    finally:
        _PROBE_TASKS.pop(run.id, None)


@router.post("/probe-runs", status_code=202)
async def create_probe_run(
    body: ProbeSuiteRequest,
    auth: AuthenticatedUser = Depends(_require_admin),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelSettingsStore = Depends(deps.get_runtime_model_config_store),
) -> ProbeRunResponse:
    settings = _current_settings(store, engine)
    provider, wire_model, override = _probe_target(settings, body.model_id)
    base_url = provider.service_config.base_url.strip()
    if not base_url:
        raise HTTPException(status_code=422, detail="请先保存模型服务连接")
    api_key, headers = _probe_auth(settings, auth, provider.id)
    credential = CREDENTIAL_LABELS[provider.auth_mode]
    run = _ProbeRun(
        run_id=uuid4().hex,
        user_id=auth.user_id,
        model_id=body.model_id,
        credential=credential,
    )
    _PROBE_RUNS[run.id] = run

    async def on_progress(
        step: int,
        total: int,
        title: str,
        result: Any,
    ) -> None:
        run.current_step = step
        run.total_steps = total
        run.current_title = title
        if result is not None:
            run.completed_results.append(result.as_dict())

    runner = ModelProbeRunner(
        base_url=base_url,
        api_key=api_key,
        model=wire_model,
        extra_headers=headers,
        max_output_tokens=override.max_tokens if override else None,
        dialect_hint=(override.dialect if override and override.dialect else ""),
        on_progress=on_progress,
    )
    task = asyncio.create_task(_execute_probe_run(run, runner, credential))
    _PROBE_TASKS[run.id] = task
    return run.response()


@router.get("/probe-runs/{run_id}")
def get_probe_run(
    run_id: str,
    auth: AuthenticatedUser = Depends(_require_admin),
) -> ProbeRunResponse:
    run = _PROBE_RUNS.get(run_id)
    if run is None or run.user_id != auth.user_id:
        raise HTTPException(status_code=404, detail="检测记录不存在或已过期")
    return run.response()


@router.post("/probe-suite")
async def run_probe_suite(
    body: ProbeSuiteRequest,
    auth: AuthenticatedUser = Depends(_require_admin),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelSettingsStore = Depends(deps.get_runtime_model_config_store),
) -> ProbeSuiteResponse:
    settings = _current_settings(store, engine)
    provider, wire_model, override = _probe_target(settings, body.model_id)
    base_url = provider.service_config.base_url.strip()
    if not base_url:
        raise HTTPException(status_code=422, detail="请先保存模型服务连接")
    api_key, headers = _probe_auth(settings, auth, provider.id)

    # 管理员已经选过方言时先试它；仍要通过实证验证，猜错会自动落到别的格式。
    runner = ModelProbeRunner(
        base_url=base_url,
        api_key=api_key,
        model=wire_model,
        extra_headers=headers,
        max_output_tokens=override.max_tokens if override else None,
        dialect_hint=(override.dialect if override and override.dialect else ""),
    )
    report = await runner.run()
    report_payload = report.as_dict()
    report_payload["model"] = body.model_id
    return ProbeSuiteResponse(
        **report_payload,
        credential=CREDENTIAL_LABELS[provider.auth_mode],
    )


class DryRunRequest(BaseModel):
    model_id: Annotated[str, Field(min_length=1, max_length=300)]
    prompt: Annotated[str, Field(max_length=2_000)] = "只回复 OK"
    # 未保存的参数草稿：预览跟随表单实时更新，不落库、不触网。
    draft_params: dict[str, Any] | None = None


class DryRunResponse(BaseModel):
    """The exact body we would send, plus how the dialect was decided."""

    request_body: dict[str, Any]
    request_url: str
    decision_trace: dict[str, Any]
    repairs: list[dict[str, str]]
    # 用哪个身份发这个请求：固定密钥还是发起人自己的访问令牌。
    credential: str


@router.post("/dry-run")
def dry_run_model_request(
    body: DryRunRequest,
    auth: AuthenticatedUser = Depends(_require_admin),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelSettingsStore = Depends(deps.get_runtime_model_config_store),
) -> DryRunResponse:
    """Show the request this model would produce, without opening a session."""
    settings = _current_settings(store, engine)
    provider, wire_model, override = _probe_target(settings, body.model_id)
    if not provider.service_config.base_url.strip():
        raise HTTPException(status_code=422, detail="请先保存模型服务连接")

    # 不放行 model / model_config_id：草稿只能调参数，不能改路由目标。
    draft_allowed = (*MODEL_REQUEST_FIELDS, "context_window", "supports_vision")
    draft = {
        key: value
        for key, value in (body.draft_params or {}).items()
        if key in draft_allowed
    }
    # 与保存后的语义对齐：草稿里显式为 None 的字段表示“清空覆盖”，
    # 既不能沿用已保存的旧值，也不能把 None 塞进配置，而是回落服务默认值。
    params: dict[str, Any] = dict(override.request_params()) if override else {}
    for key, value in draft.items():
        if value is None:
            params.pop(key, None)
        else:
            params[key] = value
    try:
        config = merge_model_config(
            provider.service_config, {"model": wire_model, **params}
        )
    except PydanticValidationError as exc:
        raise HTTPException(
            status_code=422, detail="参数草稿无效，请检查数值字段"
        ) from exc
    # 只是展示请求体，绝不能触网：固定密钥模式下探测会真实计费，
    # 而按用户令牌模式在请求之外根本没有可用凭据。
    profile = config.create_profile(probe_service=False)
    resolution = _resolve_dialect_for(profile, supports_vision=profile.supports_vision)
    repairs: list[Repair] = []
    messages = prepare_messages_for_request(
        [{"role": "user", "content": body.prompt}],
        resolution.compat,
        repairs,
    )
    kwargs, options = _build_request_kwargs(
        profile,
        messages,
        None,
        resolution.compat,
        _reasoning_decision(profile, resolution.compat),
    )
    request_body = {**kwargs, **(options.get("extra_body") or {})}
    return DryRunResponse(
        request_body=request_body,
        request_url=f"{profile.api_base.rstrip('/')}/chat/completions",
        decision_trace=resolution.as_trace(),
        repairs=[item.as_dict() for item in repairs],
        credential=CREDENTIAL_LABELS[provider.auth_mode],
    )


@router.post("/probe-suite/apply")
def apply_probe_suite(
    body: ProbeApplyRequest,
    auth: AuthenticatedUser = Depends(_require_admin),
    engine: Engine = Depends(deps.get_engine),
    store: RuntimeModelSettingsStore = Depends(deps.get_runtime_model_config_store),
    catalog_service: ModelCatalogService = Depends(deps.get_model_catalog_service),
) -> ModelConfigCollectionResponse:
    current = _current_settings(store, engine)
    provider, _ = _model_target(current, body.model_id)
    catalog_item = catalog_service.get(
        current,
        user_auth=_user_catalog_auth(auth),
        refresh_provider_ids={provider.id},
    ).get(body.model_id)
    if catalog_item is None:
        raise HTTPException(status_code=404, detail="模型不存在")
    assert catalog_item is not None
    existing = current.get_override(body.model_id) or RuntimeModelOverride(
        model_id=catalog_item.wire_model,
        config_id=catalog_item.id,
        provider_id=catalog_item.provider_id,
    )
    now = datetime.now(timezone.utc).isoformat()
    availability = body.chat_availability or existing.chat_availability
    failures = (
        0
        if availability == "available"
        else existing.consecutive_chat_failures + 1
        if availability == "unhealthy"
        else existing.consecutive_chat_failures
    )
    system_disabled = availability in {"unsupported", "unhealthy"}
    keep_admin_disabled = existing.disabled_by == "admin" and not existing.enabled
    updated_override = replace(
        existing,
        dialect=body.dialect or existing.dialect,
        max_tokens_field=body.max_tokens_field or existing.max_tokens_field,
        send_tool_choice=(
            body.send_tool_choice
            if body.send_tool_choice is not None
            else existing.send_tool_choice
        ),
        supports_text=(
            body.supports_text
            if body.supports_text is not None
            else existing.supports_text
        ),
        supports_vision=(
            body.supports_vision
            if body.supports_vision is not None
            else existing.supports_vision
        ),
        supports_reasoning=(
            body.supports_reasoning
            if body.supports_reasoning is not None
            else existing.supports_reasoning
        ),
        reasoning_capability_probed=(
            True
            if body.supports_reasoning is not None
            else existing.reasoning_capability_probed
        ),
        supports_stream_usage=(
            body.supports_stream_usage
            if body.supports_stream_usage is not None
            else existing.supports_stream_usage
        ),
        reasoning_effort_map=(
            None
            if body.reasoning_effort_map == {}
            else body.reasoning_effort_map
            if body.reasoning_effort_map is not None
            else existing.reasoning_effort_map
        ),
        thinking_off_mode=body.thinking_off_mode or existing.thinking_off_mode,
        enabled=False if system_disabled else existing.enabled,
        chat_availability=availability,
        chat_availability_reason=(body.summary if availability != "available" else ""),
        disabled_by=(
            "admin" if keep_admin_disabled else "system" if system_disabled else None
        ),
        disabled_reason=(
            existing.disabled_reason
            if keep_admin_disabled
            else "该模型仅支持批处理，不能用于即时聊天"
            if availability == "unsupported"
            else "即时聊天检测未通过，已自动停用"
            if availability == "unhealthy"
            else ""
        ),
        disabled_at=(
            existing.disabled_at
            if keep_admin_disabled
            else now
            if system_disabled
            else None
        ),
        consecutive_chat_failures=failures,
        last_probe_at=now,
        probed_at=now,
        probe_summary=body.summary or existing.probe_summary,
    )
    had_override = current.get_override(body.model_id) is not None
    updated = replace(
        current,
        model_overrides=(
            tuple(
                updated_override if item.route_id == body.model_id else item
                for item in current.model_overrides
            )
            if had_override
            else (*current.model_overrides, updated_override)
        ),
    )
    updated, catalog = _save_and_apply(
        updated,
        store=store,
        engine=engine,
        catalog_service=catalog_service,
        user_auth=_user_catalog_auth(auth),
        required_provider_ids={catalog_item.provider_id},
    )
    return _collection_response(updated, catalog, source="saved")
