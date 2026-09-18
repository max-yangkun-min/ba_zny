"""Provider usage fields shared by history and operational statistics."""

from typing import Any


def token_count(value: Any) -> int | None:
    """Unknown is not zero; providers report non-negative integer counts."""
    return value if type(value) is int and value >= 0 else None


def cached_tokens(usage: dict[str, Any] | None) -> int | None:
    if not isinstance(usage, dict):
        return None
    details = usage.get("prompt_tokens_details")
    candidates = [
        details.get("cached_tokens") if isinstance(details, dict) else None,
        usage.get("cached_tokens"),
        usage.get("prompt_cache_hit_tokens"),
    ]
    return next((count for value in candidates if (count := token_count(value)) is not None), None)
