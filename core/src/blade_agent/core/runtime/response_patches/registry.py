"""Registry for LLM response compatibility patches.

这里故意把“哪些模型使用哪些 patch”写成显眼的配置表。
新增模型兼容修复时，请先在同目录新增 patch 文件，再在
``MODEL_RESPONSE_PATCH_CONFIG`` 里追加一项，避免把模型名散落在具体实现里。
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any

from .qwen_35_xml_tool_calls import patch_inline_xml_tool_calls
from .types import ResponsePatch, ResponsePatchContext


PATCH_FUNCTIONS: dict[str, ResponsePatch] = {
    "qwen_35_xml_tool_calls": patch_inline_xml_tool_calls,
}


# 显式模型 -> patch 配置。
# 写法类似 JSON，便于以后把它移动到配置文件或环境配置中。
# 匹配规则：把真实模型名转成小写后，只要包含 models 中任意小写字符串就命中。
# 例如 model == "qwen3.5/proxy" 会命中配置项 "qwen3.5"。
MODEL_RESPONSE_PATCH_CONFIG: list[dict[str, object]] = [
    {
        "description": "qwen3.5 会把 tool_call XML 错误输出到 content/reasoning",
        "models": ["qwen3.5"],
        "patch": "qwen_35_xml_tool_calls",
    },
]


@dataclass(frozen=True, slots=True)
class ResponsePatchRule:
    name: str
    model_names: frozenset[str]
    patch: ResponsePatch

    def matches(self, model: str | None) -> bool:
        if not model:
            return False
        normalized = model.strip().lower()
        return any(configured in normalized for configured in self.model_names)


def _build_rule(item: dict[str, object]) -> ResponsePatchRule:
    patch_name = str(item["patch"])
    models = item["models"]
    if not isinstance(models, list) or not all(isinstance(model, str) for model in models):
        raise ValueError(f"invalid response patch models: {models!r}")
    return ResponsePatchRule(
        name=patch_name,
        model_names=frozenset(model.lower() for model in models),
        patch=PATCH_FUNCTIONS[patch_name],
    )


DEFAULT_RESPONSE_PATCH_RULES: tuple[ResponsePatchRule, ...] = tuple(
    _build_rule(item) for item in MODEL_RESPONSE_PATCH_CONFIG
)


def apply_response_patches(
    message: dict[str, Any],
    *,
    model: str | None,
    rules: Iterable[ResponsePatchRule] = DEFAULT_RESPONSE_PATCH_RULES,
) -> dict[str, Any]:
    context = ResponsePatchContext(model=model)
    patched = message
    for rule in rules:
        if rule.matches(model):
            patched = rule.patch(patched, context)
    return patched
