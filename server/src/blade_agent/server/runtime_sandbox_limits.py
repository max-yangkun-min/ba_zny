"""BA session concurrency preferences; sandbox container resources belong to BSS."""

from __future__ import annotations

import json
import logging

from blade_agent.host.sandbox import SessionConcurrencyLimits

from .auth import PLATFORM_USER_ID, UserDB

logger = logging.getLogger(__name__)

# Retain the existing preference key so a resource-policy cleanup does not reset
# an administrator's active-session limit. Retired container fields are opaque
# historical data, never interpreted or applied by BA.
RUNTIME_SANDBOX_LIMITS_KEY = "sandbox.resource_limits"


class SandboxLimitsError(ValueError):
    """Invalid session concurrency setting."""


def validate_limits(limits: SessionConcurrencyLimits) -> SessionConcurrencyLimits:
    if (
        type(limits.max_active_sessions_per_user) is not int
        or limits.max_active_sessions_per_user < 1
    ):
        raise SandboxLimitsError("每用户同时执行的会话上限必须为正整数")
    return limits


class RuntimeSandboxLimitsStore:
    """Read and update only BA's session concurrency setting."""

    def __init__(self, user_db: UserDB) -> None:
        self._user_db = user_db

    def load_limits(self) -> SessionConcurrencyLimits:
        raw = self._user_db.get_preference(PLATFORM_USER_ID, RUNTIME_SANDBOX_LIMITS_KEY)
        return self._parse_limits(raw)

    @staticmethod
    def _parse_limits(raw: str | None) -> SessionConcurrencyLimits:
        if raw is None:
            return SessionConcurrencyLimits()
        try:
            parsed = json.loads(raw)
            if not isinstance(parsed, dict):
                raise ValueError("saved session limits must be an object")
            defaults = SessionConcurrencyLimits()
            return validate_limits(
                SessionConcurrencyLimits(
                    max_active_sessions_per_user=parsed.get(
                        "max_active_sessions_per_user",
                        defaults.max_active_sessions_per_user,
                    ),
                )
            )
        except (TypeError, ValueError, json.JSONDecodeError):
            logger.warning("已保存的会话并发上限不合法，回落到默认值")
            return SessionConcurrencyLimits()

    def save_limits(self, limits: SessionConcurrencyLimits) -> SessionConcurrencyLimits:
        validated = validate_limits(limits)
        for _ in range(8):
            raw = self._user_db.get_preference(
                PLATFORM_USER_ID, RUNTIME_SANDBOX_LIMITS_KEY
            )
            try:
                parsed = json.loads(raw) if raw else {}
            except (TypeError, ValueError):
                parsed = {}
            if not isinstance(parsed, dict):
                parsed = {}
            # Leave retired values untouched for administrator reference. They
            # are neither returned as active settings nor forwarded to BSS.
            parsed["max_active_sessions_per_user"] = (
                validated.max_active_sessions_per_user
            )
            value = json.dumps(parsed, ensure_ascii=False)
            if self._user_db.compare_and_set_preference(
                PLATFORM_USER_ID, RUNTIME_SANDBOX_LIMITS_KEY, raw, value
            ):
                return validated
        raise SandboxLimitsError("会话并发设置正被其他管理员更新，请重新保存")
