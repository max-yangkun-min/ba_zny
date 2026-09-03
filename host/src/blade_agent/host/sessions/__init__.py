"""Session persistence and mode/template helpers."""

from __future__ import annotations

from importlib import import_module

_EXPORTS = {
    "ContextBuilder": (".context", "ContextBuilder"),
    "CURRENT_WORKSPACE_VERSION": (".manager", "CURRENT_WORKSPACE_VERSION"),
    "JsonlHistoryStore": (".history", "JsonlHistoryStore"),
    "MODES": (".modes", "MODES"),
    "ModeId": (".modes", "ModeId"),
    "ModeManager": (".modes", "ModeManager"),
    "ModeSpec": (".modes", "ModeSpec"),
    "LegacySessionLayoutError": (".manager", "LegacySessionLayoutError"),
    "SessionConfig": (".manager", "SessionConfig"),
    "SessionIndex": (".index", "SessionIndex"),
    "SessionInfo": (".index", "SessionInfo"),
    "SessionManager": (".manager", "SessionManager"),
    "SessionStatus": (".index", "SessionStatus"),
    "PayloadLogStore": (".payload_log_store", "PayloadLogStore"),
    "PayloadRecord": (".payload_log_store", "PayloadRecord"),
    "PayloadResponseSummary": (".payload_log_store", "PayloadResponseSummary"),
    "SessionActivityLeaseStore": (".activity_lease", "SessionActivityLeaseStore"),
    "ResultFeedback": ("._index_models", "ResultFeedback"),
    "SessionTemplate": (".templates", "SessionTemplate"),
    "TEMPLATES": (".templates", "TEMPLATES"),
    "TemplateId": (".templates", "TemplateId"),
    "WorkspaceVersionTooNewError": (".manager", "WorkspaceVersionTooNewError"),
    "is_daemon_backed": (".runtime_index", "is_daemon_backed"),
    "is_planning_enter": (".mode_helpers", "is_planning_enter"),
    "is_planning_exit": (".mode_helpers", "is_planning_exit"),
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
