from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from conftest import AuthHarness

_ACTIVE_AUTH_HARNESS: "AuthHarness | None" = None


def set_current_auth_harness(harness: "AuthHarness") -> None:
    global _ACTIVE_AUTH_HARNESS
    _ACTIVE_AUTH_HARNESS = harness


def get_current_auth_harness() -> "AuthHarness":
    assert _ACTIVE_AUTH_HARNESS is not None, "Auth harness is not configured"
    return _ACTIVE_AUTH_HARNESS
