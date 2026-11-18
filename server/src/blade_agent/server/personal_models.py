"""Thin adapter to Go's user-owned model and credential authority.

Synchronous lookups run in the caller's worker thread. Go owns storage,
credential encryption, destination policy and all personal-model HTTP egress.
"""
from __future__ import annotations

from dataclasses import replace
from typing import Any
from urllib.parse import quote

import httpx

from blade_agent.host.llm.config import LLMProfile

from . import deps, service_auth

AUTH_MODE = "personal_key"
UNAVAILABLE = "个人模型不可用，请重新选择"
MISSING_KEY = "这个模型还没有填写 API 密钥，请在设置 → 我的模型 里补充"

# (owner, stored payload) -> RuntimeModelSettings. Keyed on the payload so a saved
# change is picked up on the next read instead of after a timeout.
_SETTINGS_CACHE: dict[tuple[str, str], Any] = {}


def provider_id_of(model_id: str) -> str:
    """The provider half of a ``providerId::modelName`` route id.

    The encrypted credential is stored once per provider, because one API key
    covers every model on that service. Callers holding a model route id must
    reduce it to the provider before asking Go for the key.
    """
    provider_id, separator, _ = model_id.partition("::")
    return provider_id if separator else model_id


def _lookup(user_id: str, model_id: str, *, credentials: bool = False) -> dict[str, Any]:
    try:
        return deps.get_runner_internal_client().request_sync(
            "personal-models/resolve" if credentials else "personal-models/metadata",
            {"user_id": user_id, "model_id": provider_id_of(model_id)},
        )
    except httpx.HTTPStatusError as error:
        if error.response.status_code == 404:
            raise LookupError(UNAVAILABLE) from None
        raise


def write_key(user_id: str, provider_id: str, api_key: str, base_url: str, model: str = "") -> None:
    """Move a key submitted with the configuration into Go's encrypted store.

    The configuration form is where a user edits the key, but execution reads the
    credential from Go. Writing it anywhere else would leave a rotation ineffective
    and keep a copy of the secret in the user's preferences.
    """
    if not api_key:
        return
    deps.get_runner_internal_client().request_sync(
        "personal-models/upsert-key",
        {
            "user_id": user_id,
            "model_id": provider_id,
            "api_key": api_key,
            "base_url": base_url,
            "model": model,
        },
    )


def forget_key(user_id: str, provider_id: str) -> None:
    """Drop the credential of a provider the user removed.

    Without this the encrypted key outlives the provider it belonged to, and a
    later provider reusing the id would inherit it.
    """
    try:
        deps.get_runner_internal_client().request_sync(
            "personal-models/delete", {"user_id": user_id, "model_id": provider_id}
        )
    except Exception:
        # Best effort: a leftover credential is inert once the provider is gone,
        # so a failure here must not block the delete the user asked for.
        return


def check_destination(base_url: str) -> str | None:
    """Reject a service address the platform must not call, or return the reason.

    Only addresses pointing at this machine are refused; a private or plain-HTTP
    destination is the user's own choice. The rule lives in Go so that a draft
    address checked by the setup form and a stored address used for real requests
    cannot drift apart.
    """
    if not base_url:
        return None
    try:
        deps.get_runner_internal_client().request_sync(
            "personal-models/check-url", {"base_url": base_url}
        )
    except httpx.HTTPStatusError as error:
        if error.response.status_code == 422:
            detail = error.response.json().get("detail")
            return detail if isinstance(detail, str) and detail else "请检查模型服务地址"
        return "暂时无法校验这个地址，请稍后再试"
    except (httpx.HTTPError, LookupError):
        return "暂时无法校验这个地址，请稍后再试"
    return None


def reseal_destination(user_id: str, provider_id: str, base_url: str) -> None:
    """Keep the stored credential valid after the provider address changes.

    Go seals the key together with the address, so an edit that only touches the
    saved configuration would leave the ciphertext bound to the old destination
    and requests would keep going there. Providers without a stored credential
    have nothing to re-seal and are skipped.
    """
    if not base_url:
        return
    try:
        deps.get_runner_internal_client().request_sync(
            "personal-models/reseal",
            {"user_id": user_id, "model_id": provider_id, "base_url": base_url},
        )
    except (httpx.HTTPError, LookupError):
        # No credential stored yet, or Go has no record for this provider.
        return


def _saved_settings(user_id: str) -> Any:
    """The owner's saved model configuration, or None when there is none.

    ``owns_model`` and ``resolve_profile`` both run on request paths, so the
    parsed result is cached keyed on the stored payload: a saved change is seen
    immediately, and an unchanged configuration is parsed once.
    """
    try:
        store = deps.get_runtime_model_config_store().bound_to(user_id)
    except AssertionError:
        return None
    raw = store._read_raw()
    if raw is None:
        return None
    cached = _SETTINGS_CACHE.get((user_id, raw))
    if cached is not None:
        return cached
    from blade_agent.host.llm.config import EngineConfig

    settings = store.load_settings(EngineConfig())
    if len(_SETTINGS_CACHE) > 256:
        _SETTINGS_CACHE.clear()
    _SETTINGS_CACHE[(user_id, raw)] = settings
    return settings


def owns_model(user_id: str | None, model_id: str) -> bool:
    """True when ``model_id`` belongs to this user's own providers.

    Replaces the old ``personal::`` prefix check. Membership is read from the
    user's saved configuration, so it stays correct as providers are added,
    renamed or removed, and cannot be spoofed by a model name.
    """
    if not user_id or not model_id:
        return False
    settings = _saved_settings(user_id)
    if settings is None:
        return False
    return any(item.route_id == model_id for item in settings.model_overrides)


def validate_selection(user_id: str | None, model_id: str) -> str:
    """Confirm the model may run right now.

    A saved but unkeyed model is a different failure from a model that is gone:
    "reconfigure it" would send the user looking for a mistake they did not make.
    """
    if not user_id or _saved_settings(user_id) is None or not owns_model(user_id, model_id):
        raise ValueError(UNAVAILABLE)
    try:
        _lookup(user_id, model_id)
    except LookupError:
        raise ValueError(MISSING_KEY) from None
    return model_id


def get_context_window(user_id: str, model_id: str) -> int:
    return _lookup(user_id, model_id)["context_window"]


def resolve_profile(user_id: str, model_id: str, *, proxy: bool = False) -> LLMProfile:
    """Build the execution profile for one of a user's own models.

    The destination and credential come from Go, which owns the encrypted key and
    the public-address policy. Capability and request parameters come from the
    user's own ``RuntimeModelSettings``, the same record the settings page edits,
    so a configured thinking map or vision flag reaches the runner.

    ``model_capabilities_resolved`` is set because the user's settings are the
    authority: no ``/models`` round trip is spent re-deriving what the user has
    already declared. A runtime text-only mark still overrides this later.
    """
    row = _lookup(user_id, model_id, credentials=not proxy)
    if proxy:
        client = deps.get_runner_internal_client()
        base = client.base_url + "personal-models/" + quote(user_id, safe="") + "/" + quote(provider_id_of(model_id), safe="")
        key = service_auth._load_or_create_key().hex()
    else:
        base, key = row["base_url"], row["api_key"]
    profile = _user_settings_profile(user_id, model_id, row)
    return replace(
        profile,
        api_base=base,
        api_key=key,
        model_auth_mode="internal_proxy" if proxy else AUTH_MODE,
    )


def configured_profile(user_id: str, model_id: str) -> LLMProfile | None:
    """The user's saved configuration for one model, without touching credentials.

    Model listing must not depend on the encrypted key: a model the user saved
    has to appear in the picker even before (or without) a key, and the credential
    is only needed when a request is actually sent. Reading it here also fails the
    whole listing whenever one provider's key is missing or Go is unreachable,
    which hid every model the user had configured.
    """
    settings = _saved_settings(user_id)
    if settings is None:
        return None
    override = settings.get_override(model_id)
    provider = settings.get_provider(override.provider_id if override else None)
    if provider is None:
        return None
    from blade_agent.server.runtime_model_config import merge_model_config

    values = dict(override.request_params()) if override is not None else {}
    if override is not None and override.context_window:
        values["context_window"] = override.context_window
    config = merge_model_config(provider.service_config, values)
    profile = config.create_profile()
    return replace(
        profile,
        model=override.model_id if override is not None else model_id,
        config_id=model_id,
        model_auth_mode=AUTH_MODE,
        model_capabilities_resolved=True,
    )


def _user_settings_profile(user_id: str, model_id: str, row: dict[str, Any]) -> LLMProfile:
    """The user's own configuration, or a conservative default when absent.

    A model may exist in Go's credential store before any settings were saved for
    it (the simple settings form writes only base URL, key and context window).
    Falling back to the Go row keeps that case working; thinking stays off until
    the user configures it.
    """

    # The wire model name comes from the route the caller selected, never from
    # the credential record: one key covers every model on a provider, so the
    # stored value is whichever model happened to be first and would send a
    # request for model B to model A.
    wire_model = model_id.partition("::")[2] or row["model"]
    fallback = LLMProfile(
        model=wire_model, config_id=model_id, api_base=row["base_url"],
        model_auth_mode=AUTH_MODE, context_window=int(row.get("context_window") or 8192),
        supports_vision=False, enable_thinking=False, thinking_request_format="none",
        supports_stream_usage=False, supports_reasoning_effort=False, max_tokens=None,
        model_capabilities_resolved=True,
    )
    configured = configured_profile(user_id, model_id)
    if configured is None:
        return fallback
    return replace(configured, model=wire_model)


def session_llm(engine: Any, session_id: str, model: str | None) -> Any:
    """Bind all session background calls to the owner, never to the platform fallback.

    A model that looks provider-qualified but does not belong to this session's
    owner must fail loudly. Returning None would let titles, followups and memory
    fall back to the platform model, which silently sends the conversation to a
    different service than the one the user chose.
    """
    if not model:
        return None
    owner = engine._resolve_session_user_id(session_id)
    if not owner:
        raise LookupError(UNAVAILABLE)
    if owns_model(owner, model):
        from blade_agent.host.llm import OpenAICompatLLMClient

        return OpenAICompatLLMClient(resolve_profile(owner, model, proxy=True))
    if _looks_provider_qualified(model):
        raise LookupError(UNAVAILABLE)
    return None


def _looks_provider_qualified(model: str) -> bool:
    """A ``provider::model`` id can only come from a saved provider configuration."""
    provider_id, _, wire_model = model.partition("::")
    return bool(provider_id and wire_model)
