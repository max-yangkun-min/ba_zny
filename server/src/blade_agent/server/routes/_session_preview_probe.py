"""Embedding-header checks for direct session app previews."""

from __future__ import annotations

import urllib.parse
from collections.abc import Mapping


def preview_requires_proxy(
    headers: Mapping[str, str],
    *,
    parent_origin: str | None,
    target_origin: str,
) -> bool:
    """Return whether upstream headers prevent embedding in the Blade origin."""
    frame_options = headers.get("x-frame-options", "").strip().lower()
    if frame_options == "deny":
        return True
    if frame_options == "sameorigin":
        return parent_origin != target_origin
    if frame_options.startswith("allow-from "):
        allowed_origin = frame_options.removeprefix("allow-from ").strip().rstrip("/")
        return not parent_origin or allowed_origin != parent_origin.lower().rstrip("/")
    if frame_options:
        return True

    content_security_policy = headers.get("content-security-policy", "")
    frame_ancestors = next(
        (
            directive.split()
            for directive in content_security_policy.split(";")
            if directive.strip().lower().startswith("frame-ancestors ")
        ),
        None,
    )
    if not frame_ancestors:
        return False

    sources = [source.lower().rstrip("/") for source in frame_ancestors[1:]]
    if "*" in sources:
        return False
    if not parent_origin:
        return True

    normalized_parent = parent_origin.lower().rstrip("/")
    if normalized_parent in sources:
        return False
    if "'self'" in sources and normalized_parent == target_origin.lower().rstrip("/"):
        return False
    parent_scheme = urllib.parse.urlparse(normalized_parent).scheme
    if f"{parent_scheme}:" in sources:
        return False
    return True
