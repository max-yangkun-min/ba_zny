"""Host-side LLM implementations."""

from .client import OpenAICompatLLMClient, RuntimeLLMClient
from .errors import (
    ContextLengthExceeded,
    EmptyResponseError,
    ImageInputUnsupported,
    LLMError,
    ProviderLLMError,
    normalize_provider_error,
)
from .compat import (
    DIALECT_LABELS,
    DIALECTS,
    DialectMatch,
    DialectResolution,
    OpenAICompat,
    ReasoningLevel,
    REASONING_LEVELS,
    ThinkingRequestFormat,
    ThinkingRequestFormatSetting,
    normalize_reasoning_level,
    resolve_compat,
    resolve_dialect,
    suggest_dialect,
)
from .config import EngineConfig, LLMProfile, ToolResultImageMode, detect_backend, get_ssl_verify, verify_tool_call
from .payload_log import PayloadLoggingLLMClient

__all__ = [
    "detect_backend",
    "ContextLengthExceeded",
    "EmptyResponseError",
    "ImageInputUnsupported",
    "DIALECT_LABELS",
    "DIALECTS",
    "DialectMatch",
    "DialectResolution",
    "EngineConfig",
    "get_ssl_verify",
    "LLMError",
    "ProviderLLMError",
    "normalize_provider_error",
    "verify_tool_call",
    "LLMProfile",
    "normalize_reasoning_level",
    "OpenAICompat",
    "OpenAICompatLLMClient",
    "REASONING_LEVELS",
    "ReasoningLevel",
    "resolve_dialect",
    "suggest_dialect",
    "ThinkingRequestFormat",
    "ThinkingRequestFormatSetting",
    "RuntimeLLMClient",
    "PayloadLoggingLLMClient",
    "resolve_compat",
    "ToolResultImageMode",
]
