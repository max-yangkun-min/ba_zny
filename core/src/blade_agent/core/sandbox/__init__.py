"""Public sandbox interfaces."""

from __future__ import annotations

from typing import TYPE_CHECKING

from .local_sandbox import LocalSandboxProvider
from .protocol import (
    DepsInstallProvider,
    EditResult,
    ExecuteResult,
    GrepMatch,
    InteractiveProvider,
    InteractiveSession,
    LsEntry,
    ReadResult,
    SandboxExecChunk,
    SandboxInteractiveChunk,
    SandboxProvider,
    SandboxProviderFactory,
    StreamingProvider,
    WriteResult,
)
from .sandbox import Sandbox

if TYPE_CHECKING:
    from .docker_sandbox import (
        DockerSandboxProvider,
        SandboxCommError,
        SandboxConfig,
        SandboxCreateError,
        SandboxError,
    )

__all__ = [
    "DepsInstallProvider",
    "DockerSandboxProvider",
    "EditResult",
    "ExecuteResult",
    "GrepMatch",
    "InteractiveProvider",
    "InteractiveSession",
    "LocalSandboxProvider",
    "LsEntry",
    "ReadResult",
    "Sandbox",
    "SandboxCommError",
    "SandboxConfig",
    "SandboxCreateError",
    "SandboxError",
    "SandboxExecChunk",
    "SandboxInteractiveChunk",
    "SandboxProvider",
    "SandboxProviderFactory",
    "StreamingProvider",
    "WriteResult",
]


def __getattr__(name: str):
    """Lazily import DockerSandboxProvider and related exceptions."""
    if name in ("DockerSandboxProvider", "SandboxCommError", "SandboxConfig", "SandboxCreateError", "SandboxError"):
        from .docker_sandbox import (
            DockerSandboxProvider,
            SandboxCommError,
            SandboxConfig,
            SandboxCreateError,
            SandboxError,
        )
        return {
            "DockerSandboxProvider": DockerSandboxProvider,
            "SandboxCommError": SandboxCommError,
            "SandboxConfig": SandboxConfig,
            "SandboxCreateError": SandboxCreateError,
            "SandboxError": SandboxError,
        }[name]
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
