"""SDK error types."""

from __future__ import annotations


class BladeAgentKitError(Exception):
    """Base class for blade-agent-kit exceptions."""


class BladeChatError(BladeAgentKitError):
    """Raised when a streamed chat reports a fatal error."""


class BladeAuthError(BladeAgentKitError):
    """Raised when SDK-side authentication configuration is invalid."""
