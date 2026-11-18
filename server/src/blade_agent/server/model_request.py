"""User-scoped model credentials shared by runner and direct completions."""
from dataclasses import replace
from typing import Any
from fastapi import HTTPException
from blade_agent.host.llm.config import LLMProfile, USER_ID_HEADER
from . import deps, personal_models

def resolve_user_model_profile(engine: Any, model: str | None, user_id: str, *, proxy: bool = False) -> LLMProfile:
    if model and personal_models.owns_model(user_id, model):
        try:
            return personal_models.resolve_profile(user_id, model, proxy=proxy)
        except LookupError:
            raise HTTPException(422, personal_models.UNAVAILABLE) from None
    profile = engine.resolve_model_profile(model)
    # Unknown owner-qualified routes must not fall back to a platform service.
    # Known platform providers also use qualified ids; their profiles retain it.
    if model and "::" in model and profile.config_id != model:
        raise HTTPException(422, personal_models.UNAVAILABLE)
    return user_model_profile(profile, user_id)


def user_model_profile(profile: LLMProfile, user_id: str) -> LLMProfile:
    """Resolve auth from shared authority, never a socket worker's PAT cache."""
    if profile.model_auth_mode == "current_user":
        store = deps._api_key_store
        model_user = deps.model_user_id(user_id)
        token = store.first_active_v3_plaintext(model_user) if store is not None else None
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
        profile = resolve_user_model_profile(engine, model, owner, proxy=True)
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
