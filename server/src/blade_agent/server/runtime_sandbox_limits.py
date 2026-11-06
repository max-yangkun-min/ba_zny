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

# The runner parses this value with a 32-bit signed integer, so anything larger
# would be stored and reported as active while admission silently fell back to the
# platform limit. Cap both sides at the same bound.
MAX_ACTIVE_SESSIONS_PER_USER = 2**31 - 1


class SandboxLimitsError(ValueError):
    """Invalid session concurrency setting."""


def validate_limits(limits: SessionConcurrencyLimits) -> SessionConcurrencyLimits:
    if (
        type(limits.max_active_sessions_per_user) is not int
        or not 1 <= limits.max_active_sessions_per_user <= MAX_ACTIVE_SESSIONS_PER_USER
    ):
        raise SandboxLimitsError(
            f"每用户同时执行的会话上限必须是 1 到 {MAX_ACTIVE_SESSIONS_PER_USER} 之间的整数"
        )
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

    def load_user_limit(self, user_id: str) -> int | None:
        """Read one user's override; None means the platform value applies."""
        if user_id == PLATFORM_USER_ID:
            return None
        raw = self._user_db.get_preference(user_id, RUNTIME_SANDBOX_LIMITS_KEY)
        parsed = self._parse_user_row(raw)
        if parsed is None:
            return None
        return parsed

    def list_user_limits(self) -> list[tuple[str, int | None]]:
        """Return every user holding this preference key.

        A row whose value does not parse yields ``None`` rather than being
        dropped. The runner treats such a row as unset, so it is not a rule, but
        it still occupies the key: hiding it from this list while also hiding the
        user from the picker would leave no way to clear it.
        """
        result: list[tuple[str, int | None]] = []
        for user_id, raw in self._user_db.list_preferences_by_key(
            RUNTIME_SANDBOX_LIMITS_KEY
        ):
            if user_id == PLATFORM_USER_ID:
                continue
            result.append((user_id, self._parse_user_row(raw)))
        result.sort(key=lambda item: item[0])
        return result

    def save_user_limit(self, user_id: str, limit: int | None) -> int | None:
        """Set or clear one user's override.

        The stored row keeps only the session limit: retired container fields
        are platform-wide policy and must not reappear under a user key.
        """
        if user_id == PLATFORM_USER_ID:
            # The platform row shares this key; a per-user write would replace the
            # administrator setting and drop its retired fields. Global changes go
            # through save_limits.
            raise SandboxLimitsError("平台配置请使用全局会话并发设置")
        if limit is None:
            self._user_db.delete_preference(user_id, RUNTIME_SANDBOX_LIMITS_KEY)
            return None
        validated = validate_limits(
            SessionConcurrencyLimits(max_active_sessions_per_user=limit)
        )
        value = json.dumps(
            {"max_active_sessions_per_user": validated.max_active_sessions_per_user},
            ensure_ascii=False,
        )
        self._user_db.set_preference(user_id, RUNTIME_SANDBOX_LIMITS_KEY, value)
        return validated.max_active_sessions_per_user

    @staticmethod
    def _parse_user_row(raw: str | None) -> int | None:
        if raw is None:
            return None
        try:
            parsed = json.loads(raw)
            if not isinstance(parsed, dict):
                return None
            value = parsed.get("max_active_sessions_per_user")
            # Out-of-range covers rows written before the API enforced the bound:
            # the runner rejects them, so reporting one as active would show a
            # limit that admission ignores.
            if (
                type(value) is not int
                or not 1 <= value <= MAX_ACTIVE_SESSIONS_PER_USER
            ):
                return None
            return value
        except (TypeError, ValueError, json.JSONDecodeError):
            return None
