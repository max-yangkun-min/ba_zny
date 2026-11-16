"""Thin adapter to Go's user-owned model and credential authority.

Synchronous lookups run in the caller's worker thread. Go owns storage,
credential encryption, destination policy and all personal-model HTTP egress.
"""
from __future__ import annotations

from typing import Any
from urllib.parse import quote

import httpx

from blade_agent.host.llm.config import LLMProfile

from . import deps, service_auth

PREFIX = "personal::"
AUTH_MODE = "personal_key"
UNAVAILABLE = "个人模型不可用，请重新选择"


def _lookup(user_id: str, model_id: str, *, credentials: bool = False) -> dict[str, Any]:
    try:
        return deps.get_runner_internal_client().request_sync(
            "personal-models/resolve" if credentials else "personal-models/metadata",
            {"user_id": user_id, "model_id": model_id},
        )
    except httpx.HTTPStatusError as error:
        if error.response.status_code == 404:
            raise LookupError(UNAVAILABLE) from None
        raise


def validate_selection(user_id: str | None, model_id: str) -> str:
    try:
        if user_id:
            _lookup(user_id, model_id)
            return model_id
    except LookupError:
        pass
    raise ValueError(UNAVAILABLE)


def get_context_window(user_id: str, model_id: str) -> int:
    return _lookup(user_id, model_id)["context_window"]


def resolve_profile(user_id: str, model_id: str, *, proxy: bool = False) -> LLMProfile:
    row = _lookup(user_id, model_id, credentials=not proxy)
    if proxy:
        client = deps.get_runner_internal_client()
        base = client.base_url + "personal-models/" + quote(user_id, safe="") + "/" + quote(model_id, safe="")
        key = service_auth._load_or_create_key().hex()
    else:
        base, key = row["base_url"], row["api_key"]
    return LLMProfile(
        model=row["model"], config_id=model_id, api_base=base, api_key=key,
        model_auth_mode="internal_proxy" if proxy else AUTH_MODE,
        context_window=row["context_window"], supports_vision=False,
        enable_thinking=False, thinking_request_format="none",
        supports_stream_usage=False, supports_reasoning_effort=False, max_tokens=None,
    )


def session_llm(engine: Any, session_id: str, model: str | None) -> Any:
    """Bind all session background calls to the owner, never to the platform fallback."""
    if not model or not model.startswith(PREFIX):
        return None
    from blade_agent.host.llm import OpenAICompatLLMClient

    owner = engine._resolve_session_user_id(session_id)
    if not owner:
        raise LookupError(UNAVAILABLE)
    return OpenAICompatLLMClient(resolve_profile(owner, model, proxy=True))
