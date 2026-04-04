"""Host-side LLM implementations."""

from .client import OpenAICompatLLMClient
from .compat import OpenAICompat, resolve_compat
from .config import EngineConfig, LLMProfile, detect_backend, get_ssl_verify

__all__ = [
    "detect_backend",
    "EngineConfig",
    "get_ssl_verify",
    "LLMProfile",
    "OpenAICompat",
    "OpenAICompatLLMClient",
    "resolve_compat",
]
