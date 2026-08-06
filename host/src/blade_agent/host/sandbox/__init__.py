"""Public sandbox interfaces."""

from __future__ import annotations

from typing import TYPE_CHECKING

from .local import DEFAULT_MAX_PIPE_CAPTURE_BYTES, LocalSandboxProvider
from .protocol import (
    BackgroundProvider,
    DepsInstallProvider,
    SandboxExecChunk,
    SandboxProvider,
    StreamingProvider,
)
from .preflight import SandboxPreflightError, SandboxPreflightResult, run_sandbox_preflight
from .sandbox import Sandbox

if TYPE_CHECKING:
    from .docker import (
        DockerSandboxProvider,
        SandboxCommError,
        SandboxConfig,
        SandboxCreateError,
        SandboxError,
        SandboxResourceLimits,
    )

__all__ = [
    "DEFAULT_MAX_PIPE_CAPTURE_BYTES",
    "DepsInstallProvider",
    "BackgroundProvider",
    "DockerSandboxProvider",
    "LocalSandboxProvider",
    "Sandbox",
    "SandboxCommError",
    "SandboxConfig",
    "SandboxCreateError",
    "SandboxError",
    "SandboxExecChunk",
    "SandboxResourceLimits",
    "SandboxProvider",
    "SandboxPreflightError",
    "SandboxPreflightResult",
    "StreamingProvider",
    "run_sandbox_preflight",
]


def __getattr__(name: str):
    if name in {
        "DockerSandboxProvider",
        "SandboxCommError",
        "SandboxConfig",
        "SandboxCreateError",
        "SandboxError",
        "SandboxResourceLimits",
    }:
        from .docker import (
            DockerSandboxProvider,
            SandboxCommError,
            SandboxConfig,
            SandboxCreateError,
            SandboxError,
            SandboxResourceLimits,
        )

        return {
            "DockerSandboxProvider": DockerSandboxProvider,
            "SandboxCommError": SandboxCommError,
            "SandboxConfig": SandboxConfig,
            "SandboxCreateError": SandboxCreateError,
            "SandboxError": SandboxError,
            "SandboxResourceLimits": SandboxResourceLimits,
        }[name]
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
