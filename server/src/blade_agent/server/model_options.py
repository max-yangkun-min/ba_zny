"""Model option filtering, labeling, and validation."""

from __future__ import annotations

import os
from dataclasses import dataclass, field


@dataclass(frozen=True)
class ModelOption:
    id: str
    label: str
    inputModalities: list[str] = field(default_factory=lambda: ["text"])
    supportsImage: bool = False
    thinkingAvailable: bool = False


def parse_allowed_model_patterns(raw: str | None = None) -> list[str]:
    value = os.environ.get("BLADE_ALLOWED_MODELS", "") if raw is None else raw
    return [part.strip() for part in value.split(",") if part.strip()]


def parse_model_aliases(raw: str | None = None) -> dict[str, str]:
    value = os.environ.get("BLADE_MODEL_ALIASES", "") if raw is None else raw
    aliases: dict[str, str] = {}
    for item in value.split(","):
        if ":" not in item:
            continue
        model_id, label = item.split(":", 1)
        model_id = model_id.strip()
        label = label.strip()
        if model_id and label:
            aliases[model_id] = label
    return aliases


def filter_allowed_model_ids(model_ids: list[str], patterns: list[str] | None = None) -> list[str]:
    allowed = parse_allowed_model_patterns() if patterns is None else patterns
    if not allowed:
        return model_ids
    return [model_id for model_id in model_ids if any(pattern in model_id for pattern in allowed)]


def build_model_options(
    model_ids: list[str],
    input_modalities_by_id: dict[str, list[str]] | None = None,
    *,
    supports_vision: bool = True,
    thinking_available: bool = False,
) -> list[ModelOption]:
    aliases = parse_model_aliases()
    modalities_by_id = input_modalities_by_id or {}
    options: list[ModelOption] = []
    for model_id in model_ids:
        modalities = modalities_by_id.get(model_id) or ["text"]
        if not supports_vision:
            modalities = [modality for modality in modalities if modality != "image"] or ["text"]
        options.append(
            ModelOption(
                id=model_id,
                label=aliases.get(model_id, model_id),
                inputModalities=modalities,
                supportsImage="image" in modalities,
                thinkingAvailable=thinking_available,
            )
        )
    return options


def choose_default_model(default_model: str, allowed_model_ids: list[str]) -> str:
    if not allowed_model_ids:
        raise ValueError("No available models after applying BLADE_ALLOWED_MODELS")
    return default_model if default_model in allowed_model_ids else allowed_model_ids[0]


def validate_allowed_model(model: str | None) -> None:
    requested = (model or "").strip()
    if not requested:
        return
    patterns = parse_allowed_model_patterns()
    if patterns and not any(pattern in requested for pattern in patterns):
        raise ValueError("Selected model is not allowed")
