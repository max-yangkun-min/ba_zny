"""Resolve encrypted credentials and request policy for user-owned models."""
from __future__ import annotations

import os
from base64 import urlsafe_b64decode, urlsafe_b64encode
from dataclasses import replace
from typing import Any
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from blade_agent.host.llm.config import LLMProfile

from . import deps, service_auth
from .runtime_model_config import personal_service_baseline

AUTH_MODE = "personal_key"
UNAVAILABLE = "个人模型不可用，请重新选择"
MISSING_KEY = "这个模型还没有填写 API 密钥，请在设置 → 我的模型 里补充"

# (owner, stored payload) -> RuntimeModelSettings. Keyed on the payload so a saved
# change is picked up on the next read instead of after a timeout.
_SETTINGS_CACHE: dict[tuple[str, str], Any] = {}


def _credential_cipher() -> AESGCM:
    key = HKDF(
        algorithm=hashes.SHA256(),
        length=32,
        salt=None,
        info=b"blade-agent/personal-model-key/v2",
    ).derive(service_auth._load_or_create_key())
    return AESGCM(key)


def encrypt_key(owner: str, provider_id: str, api_key: str) -> str:
    nonce = os.urandom(12)
    associated = f"{owner}\0{provider_id}".encode()
    sealed = _credential_cipher().encrypt(nonce, api_key.encode(), associated)
    return urlsafe_b64encode(nonce + sealed).decode()


def decrypt_key(owner: str, provider_id: str, encrypted: str) -> str:
    if not encrypted:
        return ""
    sealed = urlsafe_b64decode(encrypted)
    associated = f"{owner}\0{provider_id}".encode()
    return _credential_cipher().decrypt(sealed[:12], sealed[12:], associated).decode()


def provider_id_of(model_id: str) -> str:
    provider_id, separator, _ = model_id.partition("::")
    return provider_id if separator else model_id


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
    settings = store.load_settings(personal_service_baseline())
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
    if not user_id or not owns_model(user_id, model_id):
        raise ValueError(UNAVAILABLE)
    settings = _saved_settings(user_id)
    provider = settings.get_provider(provider_id_of(model_id))
    if provider is None or not provider.enabled:
        raise ValueError(UNAVAILABLE)
    if provider.auth_mode != "none" and not provider.encrypted_api_key:
        raise ValueError(MISSING_KEY)
    return model_id


def get_context_window(user_id: str, model_id: str) -> int:
    profile = configured_profile(user_id, model_id)
    if profile is None:
        raise LookupError(UNAVAILABLE)
    return profile.context_window


def resolve_profile(user_id: str, model_id: str) -> LLMProfile:
    try:
        validate_selection(user_id, model_id)
    except ValueError as error:
        raise LookupError(str(error)) from error
    settings = _saved_settings(user_id)
    provider = settings.get_provider(provider_id_of(model_id))
    profile = configured_profile(user_id, model_id)
    if provider is None or profile is None:
        raise LookupError(UNAVAILABLE)
    key = "" if provider.auth_mode == "none" else decrypt_key(user_id, provider.id, provider.encrypted_api_key)
    return replace(profile, api_key=key)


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
    if override is not None and override.supports_vision is not None:
        values["supports_vision"] = override.supports_vision
    if override is not None and override.supports_reasoning is not None:
        values["enable_thinking"] = override.supports_reasoning
    headers = {
        name: value for name, value in provider.headers.items()
        if name.lower() not in {"x-user-id", "proxy-authorization"} and not name.lower().startswith("x-eval-")
    }
    config = merge_model_config(provider.service_config, {**values, "provider_headers": headers})
    profile = config.create_profile()
    return replace(
        profile,
        model=override.model_id if override is not None else model_id,
        config_id=model_id,
        proxy_url=provider.proxy_url,
        verify_ssl=provider.verify_ssl,
        model_auth_mode=AUTH_MODE,
        model_capabilities_resolved=True,
    )
