"""Host-side LLM implementations."""

from .client import ContextLengthExceeded, LLMError, OpenAICompatLLMClient
from .compat import OpenAICompat, resolve_compat
from .config import EngineConfig, LLMProfile, ToolResultImageMode, detect_backend, get_ssl_verify, verify_tool_call
from .payload_log import PayloadLoggingLLMClient

__all__ = [
    "detect_backend",
    "ContextLengthExceeded",
    "EngineConfig",
    "get_ssl_verify",
    "LLMError",
    "verify_tool_call",
    "LLMProfile",
    "OpenAICompat",
    "OpenAICompatLLMClient",
    "PayloadLoggingLLMClient",
    "resolve_compat",
    "ToolResultImageMode",
]
