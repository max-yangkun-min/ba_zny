"""Model input capability discovery for OpenAI-compatible providers."""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass, field
from typing import Any

import httpx

from .config import get_ssl_verify

logger = logging.getLogger(__name__)

MODEL_CAPABILITIES_CACHE_TTL_SECONDS = 600


@dataclass(frozen=True)
class ExtractedModels:
    ids: list[str]
    non_text_ids: set[str] = field(default_factory=set)
    input_modalities_by_id: dict[str, list[str]] = field(default_factory=dict)

    def supports_image(self, model: str, *, supports_vision: bool = True) -> bool:
        if not supports_vision:
            return False
        modalities = self.input_modalities_by_id.get(model)
        return bool(modalities and "image" in modalities)


@dataclass
class _CapabilitiesCacheEntry:
    key: tuple[str, str, bool | str]
    models: ExtractedModels | None
    expires_at: float


_model_capabilities_cache: _CapabilitiesCacheEntry | None = None
_text_only_overrides: set[tuple[str, str]] = set()


def clear_model_capabilities_cache_for_tests() -> None:
    global _model_capabilities_cache
    _model_capabilities_cache = None
    _text_only_overrides.clear()


def mark_model_text_only(api_base: str, model: str) -> None:
    if model.strip():
        _text_only_overrides.add((api_base.rstrip("/"), model.strip()))


def is_model_marked_text_only(api_base: str, model: str) -> bool:
    return (api_base.rstrip("/"), model.strip()) in _text_only_overrides


def normalize_modalities(value: Any) -> list[str] | None:
    if not isinstance(value, list):
        return None
    seen: set[str] = set()
    modalities: list[str] = []
    for item in value:
        modality = str(item).strip().lower()
        if not modality or modality in seen:
            continue
        seen.add(modality)
        modalities.append(modality)
    return modalities or None


def get_input_modalities(item: dict[str, Any]) -> list[str]:
    architecture = item.get("architecture")
    architecture = architecture if isinstance(architecture, dict) else {}
    for value in (
        item.get("input_modalities"),
        architecture.get("input_modalities"),
        item.get("input"),
        architecture.get("input"),
    ):
        modalities = normalize_modalities(value)
        if modalities is not None:
            return modalities
    return ["text"]


def extract_model_capabilities(payload: Any) -> ExtractedModels | None:
    if not isinstance(payload, dict):
        return None
    data = payload.get("data")
    if not isinstance(data, list):
        return None

    models: list[str] = []
    seen: set[str] = set()
    non_text_ids: set[str] = set()
    input_modalities_by_id: dict[str, list[str]] = {}
    for item in data:
        model_id: str | None = None
        if isinstance(item, dict):
            raw_id = item.get("id")
            if isinstance(raw_id, str):
                model_id = raw_id.strip()
            modalities = get_input_modalities(item)
            if model_id:
                input_modalities_by_id[model_id] = modalities
            if model_id and "text" not in modalities:
                non_text_ids.add(model_id)
                continue
        elif isinstance(item, str):
            model_id = item.strip()
            if model_id:
                input_modalities_by_id[model_id] = ["text"]
        if model_id and model_id not in seen:
            seen.add(model_id)
            models.append(model_id)
    return ExtractedModels(
        ids=models,
        non_text_ids=non_text_ids,
        input_modalities_by_id=input_modalities_by_id,
    )


def fetch_model_capabilities(
    *,
    base_url: str,
    api_key: str,
    timeout: float = 5,
) -> ExtractedModels | None:
    base = base_url.rstrip("/")
    if not base:
        return None

    ssl_verify = get_ssl_verify()
    cache_key = (base, api_key, ssl_verify)
    now = time.monotonic()
    global _model_capabilities_cache
    if (
        _model_capabilities_cache is not None
        and _model_capabilities_cache.key == cache_key
        and _model_capabilities_cache.expires_at > now
    ):
        return _model_capabilities_cache.models

    headers: dict[str, str] = {}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"

    try:
        response = httpx.get(
            f"{base}/models",
            headers=headers,
            timeout=timeout,
            verify=ssl_verify,
        )
        if response.status_code != 200:
            return None
        models = extract_model_capabilities(response.json())
        _model_capabilities_cache = _CapabilitiesCacheEntry(
            key=cache_key,
            models=models,
            expires_at=now + MODEL_CAPABILITIES_CACHE_TTL_SECONDS,
        )
        return models
    except Exception:
        logger.debug("model capabilities fetch failed: base_url=%s", base, exc_info=True)
        return None
