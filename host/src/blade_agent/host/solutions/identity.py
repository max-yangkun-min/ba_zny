"""The Solution identity persisted with a session."""

from __future__ import annotations

from dataclasses import dataclass
import json
from typing import Any, TypeAlias

from .ref import (
    SolutionRef,
    SolutionRefError,
    solution_ref_from_dict,
    solution_ref_manifest_id,
    solution_ref_to_dict,
)


class CorruptedSessionError(ValueError):
    """Raised when persisted session identity or snapshots are inconsistent."""


@dataclass(frozen=True, slots=True)
class SessionSolutionIdentity:
    """What a session runs and, when known, where that package comes from."""

    solution_id: str
    source_ref: SolutionRef | None

    def __post_init__(self) -> None:
        solution_id = self.solution_id.strip()
        if not solution_id:
            raise SolutionRefError("solution_identity.solution_id 必须是非空字符串")
        if solution_id != self.solution_id:
            raise SolutionRefError("solution_identity.solution_id 不能包含首尾空白")
        if self.source_ref is not None:
            expected = solution_ref_manifest_id(self.source_ref)
            if solution_id != expected:
                raise SolutionRefError(
                    "Solution 包身份不一致："
                    f"solution.yaml 的 id 必须是 {expected!r}，实际为 {solution_id!r}。"
                    "请修正 solution.yaml 后重新发布或上传。"
                )

    @classmethod
    def from_source_ref(cls, source_ref: SolutionRef) -> SessionSolutionIdentity:
        return cls(
            solution_id=solution_ref_manifest_id(source_ref),
            source_ref=source_ref,
        )

    @classmethod
    def from_snapshot(cls, solution_id: str) -> SessionSolutionIdentity:
        return cls(solution_id=solution_id, source_ref=None)


@dataclass(frozen=True, slots=True)
class SolutionSourceFilter:
    """Match sessions bound to one exact builtin or Hub package source."""

    source_ref: SolutionRef


@dataclass(frozen=True, slots=True)
class SolutionManifestIdFilter:
    """Match the manifest ID projected by source-backed or temporary snapshots."""

    solution_id: str

    def __post_init__(self) -> None:
        # Reuse the persisted identity validation without pretending this query
        # has a package source.
        SessionSolutionIdentity.from_snapshot(self.solution_id)


SessionSolutionFilter: TypeAlias = SolutionSourceFilter | SolutionManifestIdFilter


def session_solution_identity_json_prefix(solution_id: str) -> str:
    """Return the canonical JSON prefix used to query a manifest ID exactly."""
    identity = SessionSolutionIdentity.from_snapshot(solution_id)
    partial = json.dumps(
        {"solution_id": identity.solution_id},
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=True,
    )
    return f"{partial[:-1]},"


def session_solution_identity_to_dict(
    identity: SessionSolutionIdentity,
) -> dict[str, object]:
    return {
        "solution_id": identity.solution_id,
        "source_ref": (
            solution_ref_to_dict(identity.source_ref)
            if identity.source_ref is not None
            else None
        ),
    }


def session_solution_identity_from_dict(value: object) -> SessionSolutionIdentity:
    if not isinstance(value, dict):
        raise SolutionRefError("solution_identity 必须是对象")
    unexpected = set(value) - {"solution_id", "source_ref"}
    if unexpected:
        raise SolutionRefError(
            "solution_identity 只允许 solution_id 和 source_ref 字段"
        )
    solution_id = value.get("solution_id")
    if not isinstance(solution_id, str):
        raise SolutionRefError("solution_identity.solution_id 必须是非空字符串")
    raw_ref = value.get("source_ref")
    source_ref = None if raw_ref is None else solution_ref_from_dict(raw_ref)
    return SessionSolutionIdentity(solution_id=solution_id, source_ref=source_ref)


def session_solution_identity_to_json(identity: SessionSolutionIdentity) -> str:
    return json.dumps(
        session_solution_identity_to_dict(identity),
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=True,
    )


def session_solution_identity_from_json(value: str) -> SessionSolutionIdentity:
    try:
        raw: Any = json.loads(value)
    except json.JSONDecodeError as exc:
        raise SolutionRefError("solution_identity_json 不是合法 JSON") from exc
    return session_solution_identity_from_dict(raw)
