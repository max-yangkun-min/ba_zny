"""User-scoped model credentials shared by runner and direct completions."""
from dataclasses import replace
from typing import Any
from fastapi import HTTPException
from blade_agent.host.llm.config import LLMProfile, USER_ID_HEADER
from . import deps, personal_models
from .model_catalog import resolve_platform_default
from .model_runtime import build_engine_model_config
from .runtime_model_config import DEFAULT_PROVIDER_ID

def resolve_user_model_profile(engine: Any, model: str | None, user_id: str) -> LLMProfile:
    if model and personal_models.owns_model(user_id, model):
        try:
            return personal_models.resolve_profile(user_id, model)
        except LookupError:
            raise HTTPException(422, personal_models.UNAVAILABLE) from None
    if getattr(engine, "_probe_model_service_at_init", True) is False:
        return _resolve_platform_profile(model, user_id)
    profile = engine.resolve_model_profile(model)
    # Unknown owner-qualified routes must not fall back to a platform service.
    # Known platform providers also use qualified ids; their profiles retain it.
    if model and "::" in model and profile.config_id != model:
        raise HTTPException(422, personal_models.UNAVAILABLE)
    return user_model_profile(profile, user_id)


def _resolve_platform_profile(model: str | None, user_id: str) -> LLMProfile:
    settings = deps.get_runtime_model_config_store().load_settings(deps.get_startup_model_config())
    selected = (model or "").strip()
    if selected.lower() == "auto":
        selected = ""
    provider_id = selected.split("::", 1)[0] if "::" in selected else DEFAULT_PROVIDER_ID
    provider = settings.get_provider(provider_id) if selected else None
    token = None
    model_user = user_id
    if (provider is not None and provider.auth_mode == "current_user") or (
        not selected and any(p.enabled and p.auth_mode == "current_user" for p in settings.providers)
    ):
        store = deps._api_key_store
        model_user = deps.model_user_id(user_id)
        token = store.first_active_v3_plaintext(model_user) if store is not None else None
    if provider is not None and provider.enabled and provider.auth_mode == "current_user" and not token:
        raise HTTPException(409, "当前账号没有可用访问令牌，请先在设置页面生成访问令牌")

    catalog = deps.get_model_catalog_service().get(
        settings,
        user_auth=(token, {USER_ID_HEADER: model_user}) if token else None,
        refresh_provider_ids={provider_id} if selected else None,
    )
    if not selected:
        selected, _ = resolve_platform_default(settings, catalog)
    item = catalog.get(selected)
    config = build_engine_model_config(settings, item) if item is not None else None
    if item is None or config is None or config.model.strip().lower() == "auto":
        if not selected or provider_id in catalog.unavailable_provider_ids:
            raise HTTPException(422, "模型服务暂时不可用，请稍后重试或重新选择模型")
        raise HTTPException(422, f"模型“{selected}”当前不可用，请重新选择")
    profile = config.create_profile(probe_service=False)
    profile = replace(profile, backend=profile.backend or item.backend, model_capabilities_resolved=True)
    return _apply_model_auth(profile, model_user, token)


def user_model_profile(profile: LLMProfile, user_id: str) -> LLMProfile:
    """Resolve auth from shared authority, never a socket worker's PAT cache."""
    if profile.model_auth_mode == "current_user":
        store = deps._api_key_store
        model_user = deps.model_user_id(user_id)
        token = store.first_active_v3_plaintext(model_user) if store is not None else None
        return _apply_model_auth(profile, model_user, token)
    return _apply_model_auth(profile, user_id, None)


def _apply_model_auth(profile: LLMProfile, model_user: str, token: str | None) -> LLMProfile:
    if profile.model_auth_mode == "current_user":
        if not token:
            raise HTTPException(409, "当前账号没有可用访问令牌，请先在设置页面生成访问令牌")
        headers = {key: value for key, value in profile.extra_headers.items()
                   if key.lower() not in {"authorization", USER_ID_HEADER.lower()}}
        headers[USER_ID_HEADER] = model_user
        return replace(profile, api_key=token, extra_headers=headers)
    if profile.model_auth_mode == "none":
        return replace(profile, api_key="", extra_headers={key: value for key, value in profile.extra_headers.items()
                                                         if key.lower() != "authorization"})
    return profile


def session_llm(engine: Any, session_id: str, model: str | None) -> Any:
    """Use the runner's model authority for titles, followups and memory too."""
    from blade_agent.host.llm.client import RuntimeLLMClient
    from blade_agent.host.llm.errors import ProviderLLMError
    from blade_agent.host.llm.session_client import SessionScopedLLMClient

    owner = engine._resolve_session_user_id(session_id)
    if not owner:
        raise LookupError(personal_models.UNAVAILABLE)
    try:
        profile = resolve_user_model_profile(engine, model, owner)
    except HTTPException as error:
        if error.status_code != 409:
            raise
        # Finalization's 409 means "memory not ready" to Go; a missing PAT is
        # an authentication failure and must use its existing bounded backoff.
        raise ProviderLLMError(
            "authentication", str(error.detail), auth_mode="current_user", model=model,
        ) from None
    # Keep the selected destination, credentials and wire model together even
    # when a followup passes the provider-qualified route in its request config.
    return SessionScopedLLMClient(
        RuntimeLLMClient(lambda: profile, lambda _model: profile), "",
        user_id=profile.extra_headers.get(USER_ID_HEADER) if profile.model_auth_mode == "current_user" else None,
        model=profile.model,
    )
