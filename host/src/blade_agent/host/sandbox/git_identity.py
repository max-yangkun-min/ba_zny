"""Private stable Git identity helpers for project operations."""

from __future__ import annotations
import hashlib
import re
import unicodedata

DEFAULT_GIT_USER_NAME = "Blade User"
GIT_EMAIL_DOMAIN = "users.noreply.blade.local"


def normalize_git_user_name(user_name: str | None) -> str:
    """Return one safe Git author name while preserving Unicode display names."""
    safe_name = "".join(
        " " if char.isspace() else char
        for char in (user_name or "")
        if char.isspace() or unicodedata.category(char) not in {"Cc", "Cf", "Cs"}
    )
    normalized = " ".join(safe_name.split())
    if re.fullmatch(r"[^@\s]+@[^@\s]+", normalized):
        return DEFAULT_GIT_USER_NAME
    return normalized[:128] or DEFAULT_GIT_USER_NAME


def build_anonymous_git_email(user_id: str) -> str:
    """Derive one stable non-deliverable address without exposing the user ID."""
    digest = hashlib.sha256(
        f"blade-git-identity:{user_id}".encode("utf-8")
    ).hexdigest()[:12]
    return f"user-{digest}@{GIT_EMAIL_DOMAIN}"
