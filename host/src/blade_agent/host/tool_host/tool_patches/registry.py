"""Registry for tool input patches.

和 ``core/runtime/response_patches`` 同理：把"哪些模型使用哪些 patch"
写成显眼的配置表，避免把模型名散落在具体实现里。
"""

from __future__ import annotations

from collections.abc import Callable, Iterable
from dataclasses import dataclass

from .qwen_35_cjk_path_spacing import fix_path, fix_quoted_paths

# patch 函数签名
BashPatch = Callable[[str, str | None], str]  # (command, cwd) -> command
PathPatch = Callable[[str, str | None], str]  # (path, cwd) -> path

BASH_PATCH_FUNCTIONS: dict[str, BashPatch] = {
    "qwen_35_cjk_path_spacing": fix_quoted_paths,
}

PATH_PATCH_FUNCTIONS: dict[str, PathPatch] = {
    "qwen_35_cjk_path_spacing": fix_path,
}

# 显式模型 -> patch 配置。
# 匹配规则：把真实模型名转成小写后，只要包含 models 中任意小写字符串就命中。
MODEL_PATCH_CONFIG: list[dict[str, object]] = [
    {
        "description": "qwen3.5 在中英文混合路径中插入多余空格",
        "models": ["qwen3.5"],
        "patch": "qwen_35_cjk_path_spacing",
    },
]


def _matches_model(model_names: frozenset[str], model: str | None) -> bool:
    if not model:
        return False
    normalized = model.strip().lower()
    return any(configured in normalized for configured in model_names)


@dataclass(frozen=True, slots=True)
class _PatchRule:
    name: str
    model_names: frozenset[str]


def _build_rule(item: dict[str, object]) -> _PatchRule:
    patch_name = str(item["patch"])
    models = item["models"]
    if not isinstance(models, list) or not all(isinstance(m, str) for m in models):
        raise ValueError(f"invalid patch models: {models!r}")
    return _PatchRule(
        name=patch_name,
        model_names=frozenset(m.lower() for m in models),
    )


_DEFAULT_RULES: tuple[_PatchRule, ...] = tuple(_build_rule(item) for item in MODEL_PATCH_CONFIG)


def apply_bash_patches(
    command: str,
    *,
    model: str | None,
    cwd: str | None = None,
    rules: Iterable[_PatchRule] = _DEFAULT_RULES,
) -> str:
    for rule in rules:
        if _matches_model(rule.model_names, model):
            patch = BASH_PATCH_FUNCTIONS.get(rule.name)
            if patch is not None:
                command = patch(command, cwd)
    return command


def apply_path_patches(
    path: str,
    *,
    model: str | None,
    cwd: str | None = None,
    rules: Iterable[_PatchRule] = _DEFAULT_RULES,
) -> str:
    for rule in rules:
        if _matches_model(rule.model_names, model):
            patch = PATH_PATCH_FUNCTIONS.get(rule.name)
            if patch is not None:
                path = patch(path, cwd)
    return path
