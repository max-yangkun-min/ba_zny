"""Public sandbox interfaces."""

# Importing DockerSandboxProvider itself is intentionally safe here.
# The module must keep all docker package access delayed until provider instantiation
# or method execution so non-sandbox mode remains import-safe on machines without
# the docker package/daemon.
from .docker_sandbox import (
    DockerSandboxProvider,
    SandboxCommError,
    SandboxConfig,
    SandboxCreateError,
    SandboxError,
)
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
