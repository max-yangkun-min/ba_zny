"""Web search and fetch provider selection."""

from .config import WebAccessConfig
from .deepseek_client import DeepSeekClient
from .errors import WEB_ACCESS_DISABLED_MESSAGE, FailureKind, WebAccessError
from .exa_client import ExaClient

__all__ = [
    "WEB_ACCESS_DISABLED_MESSAGE",
    "ExaClient",
    "web_client",
    "FailureKind",
    "WebAccessConfig",
    "WebAccessError",
]


def web_client(config: WebAccessConfig) -> ExaClient | DeepSeekClient:
    return (
        DeepSeekClient(config) if config.provider == "deepseek" else ExaClient(config)
    )
