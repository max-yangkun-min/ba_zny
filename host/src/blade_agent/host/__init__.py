"""Host-layer implementations for Blade Agent."""

from __future__ import annotations

from importlib import import_module

import_module(
    "blade_agent.core._native_compat"
).configure_pydantic_for_native_functions()

_EXPORTS = {
    "ChatRequest": (".orchestrator", "ChatRequest"),
    "ChatResult": (".orchestrator", "ChatResult"),
    "ContextBuilder": (".sessions", "ContextBuilder"),
    "ContextLengthExceeded": (".llm", "ContextLengthExceeded"),
    "CURRENT_WORKSPACE_VERSION": (".sessions", "CURRENT_WORKSPACE_VERSION"),
    "Engine": (".engine", "Engine"),
    "EngineConfig": (".llm", "EngineConfig"),
    "JsonlHistoryStore": (".sessions", "JsonlHistoryStore"),
    "LLMError": (".llm", "LLMError"),
    "LLMProfile": (".llm", "LLMProfile"),
    "LocalExecutionRuntime": (".execution", "LocalExecutionRuntime"),
    "MODES": (".sessions", "MODES"),
    "MemoryStore": (".memory", "MemoryStore"),
    "ModeId": (".sessions", "ModeId"),
    "ModeManager": (".sessions", "ModeManager"),
    "ModeSpec": (".sessions", "ModeSpec"),
    "OpenAICompatLLMClient": (".llm", "OpenAICompatLLMClient"),
    "PromptBuildResult": (".orchestrator", "PromptBuildResult"),
    "PromptBuilder": (".orchestrator", "PromptBuilder"),
    "SessionConfig": (".sessions", "SessionConfig"),
    "SessionExecutionRuntime": (".execution", "SessionExecutionRuntime"),
    "SessionIndex": (".sessions", "SessionIndex"),
    "SessionManager": (".sessions", "SessionManager"),
    "SkillMeta": (".skills", "SkillMeta"),
    "SkillRegistry": (".skills", "SkillRegistry"),
    "WorkspaceVersionTooNewError": (".sessions", "WorkspaceVersionTooNewError"),
}

__all__ = sorted(_EXPORTS)


def __getattr__(name: str):
    if name not in _EXPORTS:
        raise AttributeError(name)
    module_name, attr_name = _EXPORTS[name]
    module = import_module(module_name, __name__)
    value = getattr(module, attr_name)
    globals()[name] = value
    return value


def __dir__() -> list[str]:
    return sorted(set(globals()) | set(__all__))
