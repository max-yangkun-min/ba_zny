"""Types shared by instruction discovery, reading, and rendering."""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, Mapping, Protocol, TypeAlias

InstructionScope: TypeAlias = Literal[
    "home",
    "solution",
    "solution-role",
    "workspace",
]

STRUCTURAL_REJECTION_CATEGORIES = frozenset(
    {
        "out-of-root",
        "dangling-link",
        "symlink-loop",
        "non-regular-target",
        "duplicate-canonical-target",
        "overall-byte-limit",
    }
)
TRANSIENT_FAILURE_CATEGORIES = frozenset(
    {
        "permission-denied",
        "read-failed",
        "resolve-failed",
        "symlink-race",
        "target-changed",
        "target-missing-or-raced",
        "template-render-failed",
    }
)
REJECTION_CATEGORIES = STRUCTURAL_REJECTION_CATEGORIES | TRANSIENT_FAILURE_CATEGORIES


def rejection_category(reason: str | None) -> str | None:
    """Return a safe, classified rejection category without diagnostic detail."""
    if reason is None:
        return None
    category = reason.partition(":")[0]
    return category if category in REJECTION_CATEGORIES else "read-failed"


def has_transient_failure(
    diagnostics: tuple["InstructionDiagnostic", ...],
) -> bool:
    return any(
        rejection_category(item.rejection_reason) in TRANSIENT_FAILURE_CATEGORIES
        for item in diagnostics
    )


@dataclass(frozen=True, slots=True)
class SafeFileRead:
    content: str | None
    rejection_reason: str | None = None
    truncated: bool = False


class InstructionFileSystem(Protocol):
    """Narrow filesystem contract for local Solution snapshots and tests."""

    def lexists(self, path: Path) -> bool: ...

    def canonical_path(self, path: Path) -> Path: ...

    def read_file_no_follow(
        self,
        path: Path,
        *,
        authorized_root: Path,
        max_bytes: int,
    ) -> SafeFileRead: ...


@dataclass(frozen=True, slots=True)
class InstructionDiscoveryConfig:
    host_file_system: InstructionFileSystem
    # Runtime sources use one batch adapter. Discovery never invokes this field
    # directly when it contains that adapter; prompt_contribution splits runtime
    # and local snapshot work before calling the local discovery functions.
    workspace_file_system: Any
    home_file_system: Any | None = None
    home_root: Path | None = None
    solution_root: Path | None = None
    role_root: Path | None = None
    workspace_root: Path | None = None
    workspace_cwd: Path | None = None
    home_visible_root: str = "/runtime/home"
    solution_visible_root: str = "/runtime/solution"
    workspace_visible_root: str = "/workspace"
    solution_template_context: Mapping[str, Any] = field(default_factory=dict)
    role_template_context: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True, slots=True)
class InstructionCandidate:
    discovered_path: Path
    agent_visible_path: str
    scope: InstructionScope
    authorized_root: Path
    file_system: InstructionFileSystem
    is_template: bool = False
    template_context: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True, slots=True)
class InlineInstructionSource:
    source_path: str
    agent_visible_path: str
    scope: InstructionScope
    content: str
    is_template: bool = False
    template_context: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True, slots=True)
class InstructionDiscoveryResult:
    candidates: tuple[InstructionCandidate, ...]
    errors: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class InstructionDiagnostic:
    discovered_path: str
    resolved_target: str | None
    agent_visible_path: str
    scope: InstructionScope
    adopted: bool
    rejection_reason: str | None
    truncated: bool


@dataclass(frozen=True, slots=True)
class InstructionDocument:
    discovered_path: Path
    resolved_target: Path
    agent_visible_path: str
    scope: InstructionScope
    content: str
    is_template: bool
    template_context: Mapping[str, Any]
    diagnostic_index: int


@dataclass(frozen=True, slots=True)
class InstructionReadResult:
    documents: tuple[InstructionDocument, ...]
    diagnostics: tuple[InstructionDiagnostic, ...]


@dataclass(frozen=True, slots=True)
class RenderedInstructions:
    content: str
    diagnostics: tuple[InstructionDiagnostic, ...]


@dataclass(frozen=True, slots=True)
class InstructionBlock:
    """One rendered instruction file, before it is wrapped in an envelope.

    Keeping the blocks separate lets each scope group become its own Context
    atom while the byte budget is still allocated once across all of them.
    """

    scope: str
    diagnostic_index: int
    body: str
