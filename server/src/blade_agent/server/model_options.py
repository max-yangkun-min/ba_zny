"""Model option labeling and metadata."""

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
    reasoningLevels: list[str] = field(default_factory=list)
    defaultReasoningLevel: str = ""
    # 把这个模型发给 ModelsConfig.baseUrl 那个服务时该用的名字。`id` 是平台内部
    # 的模型标识，接了多个 provider 时形如 `provider-xxx::name`，直接发给
    # baseUrl 会被拒（模型不存在）。不在 baseUrl 那个服务上的模型这里为空串。
    serviceModelId: str = ""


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
        # 缺少能力字段时兼容旧服务并默认文本；显式空数组则表示没有
        # 输入能力，不能再被伪装成文本模型。
        modalities = (
            list(modalities_by_id[model_id])
            if model_id in modalities_by_id
            else ["text"]
        )
        if not supports_vision:
            modalities = [modality for modality in modalities if modality != "image"]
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
        raise ValueError("No available models")
    return default_model if default_model in allowed_model_ids else allowed_model_ids[0]
