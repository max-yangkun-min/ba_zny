"""Explicit Solution inputs accepted by session creation."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import TypeAlias

from .identity import SessionSolutionIdentity
from .model import Solution
from .ref import BuiltinSolutionRef, SolutionRef


@dataclass(frozen=True, slots=True)
class CreateWithLatestSolution:
    solution_ref: SolutionRef


@dataclass(frozen=True, slots=True)
class CreateWithSolutionPackage:
    solution: Solution
    solution_identity: SessionSolutionIdentity

    def __post_init__(self) -> None:
        _validate_solution_identity(self.solution, self.solution_identity)
        if isinstance(self.solution_identity.source_ref, BuiltinSolutionRef):
            raise ValueError(
                "内置 Solution 必须通过 CreateWithLatestSolution 从镜像读取"
            )


@dataclass(frozen=True, slots=True)
class CreateFromSessionSnapshot:
    """Create from an immutable Solution plus the source session's Skill tree."""

    solution: Solution
    solution_identity: SessionSolutionIdentity
    skill_snapshot_root: Path

    def __post_init__(self) -> None:
        _validate_solution_identity(self.solution, self.solution_identity)
        if not self.skill_snapshot_root.is_dir():
            raise ValueError(
                "会话的 Skill 快照不存在；请从原会话重新导出，或使用 Hub 最新方案创建新会话。"
            )


SessionSolutionInput: TypeAlias = (
    CreateWithLatestSolution
    | CreateWithSolutionPackage
    | CreateFromSessionSnapshot
)


def _validate_solution_identity(
    solution: Solution,
    identity: SessionSolutionIdentity,
) -> None:
    if solution.id != identity.solution_id:
        raise ValueError(
            "Solution 快照身份不一致："
            f"清单 id 为 {solution.id!r}，会话身份为 {identity.solution_id!r}。"
        )
    if getattr(solution, "ref", None) != identity.source_ref:
        raise ValueError(
            "Solution 快照来源不一致；请重新下载 Hub 方案或重新上传临时方案。"
        )
