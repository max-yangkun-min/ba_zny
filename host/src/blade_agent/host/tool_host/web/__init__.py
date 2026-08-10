"""Web search and fetch backed by Exa."""

from .config import WebAccessConfig
from .errors import WEB_ACCESS_DISABLED_MESSAGE, FailureKind, WebAccessError
from .exa_client import ExaClient

__all__ = [
    "WEB_ACCESS_DISABLED_MESSAGE",
    "ExaClient",
    "FailureKind",
    "WebAccessConfig",
    "WebAccessError",
]
