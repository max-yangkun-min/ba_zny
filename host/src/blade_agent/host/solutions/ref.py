"""Structured identity for built-in and Hub Solutions."""

from __future__ import annotations

from dataclasses import dataclass
import json
from typing import Any, Literal, TypeAlias


class SolutionRefError(ValueError):
    """Raised when a Solution reference is incomplete or ambiguous."""


@dataclass(frozen=True, slots=True)
class BuiltinSolutionRef:
    name: str
    source: Literal["builtin"] = "builtin"

    def __post_init__(self) -> None:
        _validate_part(self.name, "name")


@dataclass(frozen=True, slots=True)
class HubSolutionRef:
    org: str
    name: str
    source: Literal["hub"] = "hub"

    def __post_init__(self) -> None:
        _validate_part(self.org, "org")
        _validate_part(self.name, "name")


SolutionRef: TypeAlias = BuiltinSolutionRef | HubSolutionRef


def solution_ref_from_dict(value: object) -> SolutionRef:
    if not isinstance(value, dict):
        raise SolutionRefError("solution_ref 必须是对象")
    source = value.get("source")
    if source == "builtin":
        unexpected = set(value) - {"source", "name"}
        if unexpected:
            raise SolutionRefError(
                "内置 solution_ref 只允许 source 和 name 字段"
            )
        return BuiltinSolutionRef(name=_required_string(value, "name"))
    if source == "hub":
        unexpected = set(value) - {"source", "org", "name"}
        if unexpected:
            raise SolutionRefError(
                "Hub solution_ref 只允许 source、org 和 name 字段"
            )
        return HubSolutionRef(
            org=_required_string(value, "org"),
            name=_required_string(value, "name"),
        )
    raise SolutionRefError("solution_ref.source 必须是 'builtin' 或 'hub'")


def solution_ref_to_dict(ref: SolutionRef) -> dict[str, str]:
    if isinstance(ref, HubSolutionRef):
        return {"source": "hub", "org": ref.org, "name": ref.name}
    return {"source": "builtin", "name": ref.name}


def solution_ref_to_json(ref: SolutionRef) -> str:
    return json.dumps(
        solution_ref_to_dict(ref),
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=True,
    )


def solution_ref_from_json(value: str) -> SolutionRef:
    try:
        raw: Any = json.loads(value)
    except json.JSONDecodeError as exc:
        raise SolutionRefError("solution_ref_json 不是合法 JSON") from exc
    return solution_ref_from_dict(raw)


def solution_ref_manifest_id(ref: SolutionRef) -> str:
    if isinstance(ref, HubSolutionRef):
        return f"{ref.org}/{ref.name}"
    return ref.name


def solution_ref_scope_key(ref: SolutionRef) -> str:
    """Stable string key for stores that cannot persist a structured owner."""
    if isinstance(ref, HubSolutionRef):
        return f"hub:{ref.org}/{ref.name}"
    return f"builtin:{ref.name}"


def hub_solution_ref_from_id(value: str) -> HubSolutionRef:
    raw = (value or "").strip().strip("/")
    parts = raw.split("/")
    if len(parts) != 2 or not all(parts):
        raise SolutionRefError(_published_solution_guidance(value))
    try:
        return HubSolutionRef(org=parts[0], name=parts[1])
    except SolutionRefError as exc:
        raise SolutionRefError(_published_solution_guidance(value)) from exc


def solution_ref_from_external_id(
    value: str,
    *,
    builtin_names: set[str] | frozenset[str],
) -> SolutionRef:
    raw = (value or "").strip()
    if raw == "default":
        raw = "general_chat"
    if raw in builtin_names:
        return BuiltinSolutionRef(name=raw)
    return hub_solution_ref_from_id(raw)


def published_solution_guidance(value: str) -> str:
    return _published_solution_guidance(value)


def _published_solution_guidance(value: str) -> str:
    shown = (value or "").strip() or "<空>"
    return (
        f"{shown!r} 不是有效的已发布 Solution 坐标。"
        "请发布到 Hub 后使用完整的 '组织/名称'（例如 'acme/expense-review'），"
        "或通过 SDK 上传临时 Solution 文件。"
    )


def _required_string(value: dict[object, object], field: str) -> str:
    raw = value.get(field)
    if not isinstance(raw, str) or not raw.strip():
        raise SolutionRefError(f"solution_ref.{field} 必须是非空字符串")
    return raw.strip()


def _validate_part(value: str, field: str) -> None:
    if not isinstance(value, str) or not value.strip():
        raise SolutionRefError(f"solution_ref.{field} 必须是非空字符串")
    if value != value.strip() or value in {".", ".."}:
        raise SolutionRefError(f"solution_ref.{field} 不合法: {value!r}")
    if "/" in value or "\\" in value or any(ord(char) < 32 for char in value):
        raise SolutionRefError(f"solution_ref.{field} 不合法: {value!r}")
