"""Authoritative Session workspace identity shared across host domains."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from blade_agent.core.runtime.types import PathNamespace


@dataclass(frozen=True, slots=True)
class WorkspaceRuntimeContext:
    """One authoritative view of a Session workspace for chat execution."""

    host_path: Path
    tool_cwd: str
    lease_binding: str
    validate_host_path: bool
    runtime_home: str | None = None
    path_namespace: PathNamespace = "sandbox"
