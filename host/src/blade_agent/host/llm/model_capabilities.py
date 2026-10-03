"""Model input capability discovery for OpenAI-compatible providers."""

from __future__ import annotations

import logging
import threading
import time
import uuid
from dataclasses import dataclass, field
from typing import Any

import httpx

from .config import get_ssl_verify

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class ExtractedModels:
    ids: list[str]
    asr_ids: set[str] = field(default_factory=set)
    input_modalities_by_id: dict[str, list[str]] = field(default_factory=dict)
    context_window_by_id: dict[str, int] = field(default_factory=dict)
    tokenizer_family_by_id: dict[str, str] = field(default_factory=dict)
    # Rich OpenAI-compatible catalogs such as llm2 expose these facts directly.
    reasoning_by_id: dict[str, bool] = field(default_factory=dict)
    reasoning_effort_map_by_id: dict[str, dict[str, str | None]] = field(
        default_factory=dict
    )

    def resolve_model_id(self, model: str) -> str | None:
        model = model.strip()
        if not model:
            return None
        if model in self.input_modalities_by_id:
            return model

        matches = [
            model_id
            for model_id in self.input_modalities_by_id
            if model_id.rsplit("/", 1)[-1] == model
        ]
        return matches[0] if len(matches) == 1 else None

    def supports_image(self, model: str, *, supports_vision: bool = True) -> bool:
        if not supports_vision:
            return False
        resolved_model = self.resolve_model_id(model)
        modalities = self.input_modalities_by_id.get(resolved_model or "")
        return bool(modalities and "image" in modalities)

    def context_window(self, model: str) -> int | None:
        resolved_model = self.resolve_model_id(model)
        return self.context_window_by_id.get(resolved_model or "")

    def tokenizer_family(self, model: str) -> str | None:
        resolved_model = self.resolve_model_id(model)
        return self.tokenizer_family_by_id.get(resolved_model or "")

    def supports_reasoning(self, model: str) -> bool | None:
        resolved_model = self.resolve_model_id(model)
        return self.reasoning_by_id.get(resolved_model or "")

    def reasoning_effort_map(self, model: str) -> dict[str, str | None]:
        resolved_model = self.resolve_model_id(model)
        return dict(self.reasoning_effort_map_by_id.get(resolved_model or "", {}))


_text_only_overrides: set[tuple[str, str]] = set()
_text_only_overrides_lock = threading.Lock()
# Runner observations belong to this Python process's existing reset boundary.
# Reads reuse the process epoch; only individual resets need a model entry.
_vision_override_epoch = uuid.uuid4().hex
_model_vision_override_epochs: dict[tuple[str, str], str] = {}

# Capability discovery is used by several layers during one completion (model
# selection, multimodal policy and request preparation).  Keep a short-lived
# process-local cache so those paths share a single /models request.  Failures
# are deliberately not cached: a transient provider outage should recover on
# the next call.
_CAPABILITIES_CACHE_TTL = 30.0
_CAPABILITIES_CACHE_MAX_SIZE = 256
_capabilities_cache: dict[
    tuple[str, str, tuple[tuple[str, str], ...], int], tuple[ExtractedModels, float]
] = {}
_capabilities_cache_lock = threading.RLock()


def clear_model_capabilities_cache() -> None:
    """Clear the process-local /models cache (primarily useful in tests)."""
    with _capabilities_cache_lock:
        _capabilities_cache.clear()


def clear_model_capability_overrides() -> None:
    global _vision_override_epoch
    with _text_only_overrides_lock:
        _text_only_overrides.clear()
        _model_vision_override_epochs.clear()
        _vision_override_epoch = uuid.uuid4().hex


def mark_model_text_only(api_base: str, model: str) -> None:
    if model.strip():
        with _text_only_overrides_lock:
            _text_only_overrides.add((api_base.rstrip("/"), model.strip()))


def is_model_marked_text_only(api_base: str, model: str) -> bool:
    with _text_only_overrides_lock:
        return (api_base.rstrip("/"), model.strip()) in _text_only_overrides


def get_model_vision_override_epoch(api_base: str, model: str) -> str:
    """Return the non-sensitive reset token for runner text-only observations."""
    with _text_only_overrides_lock:
        return _model_vision_override_epochs.get(
            (api_base.rstrip("/"), model.strip()), _vision_override_epoch
        )


def is_known_text_only_model(model: str) -> bool:
    """Known text-only model families before a provider catalog is available."""
    name = model.strip().lower().rsplit("/", 1)[-1]
    return name.startswith(("deepseek-v4", "deepseekv4"))


def clear_model_text_only_override(api_base: str, model: str) -> None:
    key = (api_base.rstrip("/"), model.strip())
    with _text_only_overrides_lock:
        _text_only_overrides.discard(key)
        _model_vision_override_epochs[key] = uuid.uuid4().hex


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


def get_context_window(item: dict[str, Any]) -> int | None:
    candidates: list[int] = []
    for value in (
        item.get("context_length"),
        item.get("context_window"),
        item.get("contextWindow"),
        item.get("max_model_len"),
        item.get("maxModelLen"),
    ):
        parsed = _positive_int(value)
        if parsed is not None:
            candidates.append(parsed)

    top_provider = item.get("top_provider")
    if isinstance(top_provider, dict):
        for value in (
            top_provider.get("context_length"),
            top_provider.get("context_window"),
            top_provider.get("contextWindow"),
        ):
            parsed = _positive_int(value)
            if parsed is not None:
                candidates.append(parsed)
    return min(candidates) if candidates else None


def get_reasoning_declaration(
    item: dict[str, Any],
) -> tuple[bool | None, dict[str, str | None]]:
    """Read explicit reasoning metadata without inferring it from a dialect."""
    raw_map = item.get("reasoning_effort_map")
    if raw_map is None:
        raw_map = item.get("thinkingLevelMap")
    if raw_map is None:
        raw_map = item.get("thinking_level_map")
    effort_map: dict[str, str | None] = {}
    if isinstance(raw_map, dict):
        for level, effort in raw_map.items():
            if not isinstance(level, str) or not level.strip():
                continue
            if effort is None:
                effort_map[level.strip()] = None
            elif isinstance(effort, str) and effort.strip():
                effort_map[level.strip()] = effort.strip()

    declared = item.get("reasoning")
    if isinstance(declared, bool):
        return declared, effort_map
    supported_parameters = item.get("supported_parameters")
    if isinstance(supported_parameters, list):
        names = {str(value).strip().lower() for value in supported_parameters}
        if {"reasoning", "reasoning_effort"} & names:
            return True, effort_map
    if isinstance(item.get("thinking"), dict) or effort_map:
        return True, effort_map
    return None, effort_map


def get_tokenizer_family(item: dict[str, Any]) -> str | None:
    architecture = item.get("architecture")
    architecture = architecture if isinstance(architecture, dict) else {}
    for value in (architecture.get("tokenizer"), item.get("tokenizer")):
        family = normalize_tokenizer_family(value)
        if family:
            return family
    return None


def normalize_tokenizer_family(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    lowered = value.strip().lower()
    if not lowered:
        return None
    if "deepseek" in lowered:
        return "deepseek"
    if "qwen" in lowered:
        return "qwen3.5"
    if "minimax" in lowered:
        return "minimax-m2"
    if "glm" in lowered:
        return "glm5" if "5" in lowered else "glm4.5"
    return lowered.replace(" ", "-").replace("_", "-")


def _positive_int(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return None
    return parsed if parsed > 0 else None


def extract_model_capabilities(payload: Any) -> ExtractedModels | None:
    if not isinstance(payload, dict):
        return None
    data = payload.get("data")
    if not isinstance(data, list):
        return None

    models: list[str] = []
    seen: set[str] = set()
    asr_ids: set[str] = set()
    input_modalities_by_id: dict[str, list[str]] = {}
    context_window_by_id: dict[str, int] = {}
    tokenizer_family_by_id: dict[str, str] = {}
    reasoning_by_id: dict[str, bool] = {}
    reasoning_effort_map_by_id: dict[str, dict[str, str | None]] = {}
    for item in data:
        model_id: str | None = None
        if isinstance(item, dict):
            raw_id = item.get("id")
            if isinstance(raw_id, str):
                model_id = raw_id.strip()
            modalities = get_input_modalities(item)
            if model_id:
                input_modalities_by_id[model_id] = modalities
                context_window = get_context_window(item)
                if context_window is not None:
                    context_window_by_id[model_id] = context_window
                reasoning, reasoning_map = get_reasoning_declaration(item)
                if reasoning is not None:
                    reasoning_by_id[model_id] = reasoning
                if reasoning_map:
                    reasoning_effort_map_by_id[model_id] = reasoning_map
                tokenizer_family = get_tokenizer_family(item)
                if tokenizer_family is not None:
                    tokenizer_family_by_id[model_id] = tokenizer_family
            if model_id and str(item.get("kind", "")).strip().lower() == "asr":
                asr_ids.add(model_id)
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
        asr_ids=asr_ids,
        input_modalities_by_id=input_modalities_by_id,
        context_window_by_id=context_window_by_id,
        tokenizer_family_by_id=tokenizer_family_by_id,
        reasoning_by_id=reasoning_by_id,
        reasoning_effort_map_by_id=reasoning_effort_map_by_id,
    )


def fetch_model_capabilities(
    *,
    base_url: str,
    api_key: str,
    timeout: float = 5,
    extra_headers: dict[str, str] | None = None,
    force_refresh: bool = False,
) -> ExtractedModels | None:
    base = base_url.rstrip("/")
    if not base:
        return None

    ssl_verify = get_ssl_verify()
    headers = dict(extra_headers or {})
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    # Include the transport function identity so test/mocking transports cannot
    # accidentally reuse entries populated by a different provider response.
    # In production ``httpx.get`` is stable and this remains a normal
    # base/credentials/headers keyed cache.
    cache_key = (base, api_key, tuple(sorted(headers.items())), id(httpx.get))
    now = time.monotonic()
    with _capabilities_cache_lock:
        cached = None if force_refresh else _capabilities_cache.get(cache_key)
        if cached is not None:
            if now - cached[1] < _CAPABILITIES_CACHE_TTL:
                return cached[0]
            _capabilities_cache.pop(cache_key, None)

    try:
        response = httpx.get(
            f"{base}/models",
            headers=headers,
            timeout=timeout,
            verify=ssl_verify,
        )
        if response.status_code != 200:
            return None
        capabilities = extract_model_capabilities(response.json())
        if capabilities is not None:
            with _capabilities_cache_lock:
                if len(_capabilities_cache) >= _CAPABILITIES_CACHE_MAX_SIZE:
                    oldest = min(
                        _capabilities_cache,
                        key=lambda key: _capabilities_cache[key][1],
                    )
                    _capabilities_cache.pop(oldest, None)
                _capabilities_cache[cache_key] = (capabilities, time.monotonic())
        return capabilities
    except Exception:
        logger.debug(
            "model capabilities fetch failed: base_url=%s", base, exc_info=True
        )
        return None
