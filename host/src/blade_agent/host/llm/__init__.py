"""Host-side LLM implementations."""

from .client import OpenAICompatLLMClient
from .compat import OpenAICompat, resolve_compat
from .config import EngineConfig, LLMProfile, detect_backend, get_ssl_verify, verify_tool_call

__all__ = [
    "detect_backend",
    "EngineConfig",
    "get_ssl_verify",
    "verify_tool_call",
    "LLMProfile",
    "OpenAICompat",
    "OpenAICompatLLMClient",
    "resolve_compat",
]
