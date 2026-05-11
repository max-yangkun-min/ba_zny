"""Helpers for dynamically loaded skill tools."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import TYPE_CHECKING, Any

from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec

if TYPE_CHECKING:
    from ..skills import SkillMeta
    from .skill import SkillToolProvider

_DESCRIPTION_SECTION_RE = re.compile(
    r"^\s*(args|arguments|parameters|returns|raises|examples?)\s*:?\s*$",
    re.IGNORECASE,
)
_FIRST_SENTENCE_RE = re.compile(
    r"^(.+?[。！？!?])(?:\s|$)|^(.+?\.)(?:\s|$)"
)
_LLM_FUNCTION_NAME_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_META_DISPLAY_NAME_KEY = "_meta_display_name"
_META_DISPLAY_NAME_PATTERN = r"^[一-鿿]{5,10}$"


def _json_error(message: str) -> ToolResult:
    return ToolResult(output=json.dumps({"error": message}, ensure_ascii=False), is_error=True)


def _meta_display_name_schema() -> dict[str, Any]:
    return {
        "type": "string",
        "pattern": _META_DISPLAY_NAME_PATTERN,
        "minLength": 5,
        "maxLength": 10,
        "description": (
            "本次调用的中文意图描述，必须是 5-10 个汉字；"
            "用动宾结构概括这次调用要做什么；"
            "严禁英文、拼音、数字、标点或空格；"
            "示例：查询订单详情、生成月度报表、校验合同条款"
        ),
    }


def _augment_parameters_with_display_name(params: dict[str, Any] | None) -> dict[str, Any]:
    base: dict[str, Any] = dict(params or {})
    base["type"] = base.get("type", "object")
    properties = dict(base.get("properties") or {})
    properties.setdefault(_META_DISPLAY_NAME_KEY, _meta_display_name_schema())
    base["properties"] = properties
    required = list(base.get("required") or [])
    if _META_DISPLAY_NAME_KEY not in required:
        required.append(_META_DISPLAY_NAME_KEY)
    base["required"] = required
    return base


def _one_sentence_description(value: str) -> str:
    text = str(value or "").strip()
    if not text:
        return ""

    lines: list[str] = []
    for raw_line in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        line = raw_line.strip()
        if not line:
            if lines:
                break
            continue
        if _DESCRIPTION_SECTION_RE.match(line):
            break
        lines.append(line)

    compact = " ".join(" ".join(lines or [text]).split())
    match = _FIRST_SENTENCE_RE.match(compact)
    summary = next((group for group in match.groups() if group), compact) if match else compact
    return summary[:200].rstrip()


def _is_valid_llm_function_name(value: str) -> bool:
    return bool(_LLM_FUNCTION_NAME_RE.fullmatch(str(value or "")))


class _LoadedSkillToolProvider:
    def __init__(
        self,
        owner: SkillToolProvider,
        *,
        meta: SkillMeta,
        skill_dir: Path,
        specs: list[ToolSpec],
    ) -> None:
        self._owner = owner
        self._meta = meta
        self._skill_dir = skill_dir
        self._specs = {spec.name: spec for spec in specs}
        self.name = f"skill_dynamic:{meta.skill_id}"

    def list_tools(self) -> list[ToolSpec]:
        return list(self._specs.values())

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: ToolCallContext,
    ) -> ToolResult:
        if tool_name not in self._specs:
            return _json_error(f"未知技能工具: {tool_name}")
        if not isinstance(arguments, dict):
            return _json_error("工具参数必须是对象")
        raw_display_name = arguments.get(_META_DISPLAY_NAME_KEY)
        if not isinstance(raw_display_name, str):
            return _json_error(
                f"{_META_DISPLAY_NAME_KEY} 必填，必须是 5-10 个汉字的中文意图描述"
            )
        display_name = raw_display_name.strip()
        if not re.fullmatch(_META_DISPLAY_NAME_PATTERN, display_name):
            return _json_error(
                f"{_META_DISPLAY_NAME_KEY} 必须是 5-10 个汉字，"
                "严禁英文/拼音/数字/标点/空格；示例：查询订单详情"
            )
        forwarded = {
            key: value
            for key, value in arguments.items()
            if key != _META_DISPLAY_NAME_KEY
        }
        return await self._owner._invoke_skill_tool(
            meta=self._meta,
            skill_dir=self._skill_dir,
            requested_skill_id=self._meta.skill_id,
            tool_local_name=tool_name,
            tool_args=forwarded,
            context=context,
            invocation_mode="dynamic_tool",
        )
