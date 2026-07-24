"""Git URL parsing for project import and user-visible messages."""

from __future__ import annotations

import re
from urllib.parse import urlsplit, urlunsplit


def display_git_url(raw_url: str) -> str:
    """Return a repository location without credentials or query secrets."""
    value = raw_url.strip()
    if not value:
        return ""
    if "://" not in value:
        value = value.rsplit("@", 1)[-1]
        return value.split("?", 1)[0].split("#", 1)[0]
    try:
        parsed = urlsplit(value)
        hostname = parsed.hostname or ""
        if not hostname:
            return ""
        if ":" in hostname and not hostname.startswith("["):
            hostname = f"[{hostname}]"
        port = f":{parsed.port}" if parsed.port is not None else ""
        return urlunsplit(
            (parsed.scheme, f"{hostname}{port}", parsed.path, "", "")
        )
    except ValueError:
        return ""


def git_repo_folder_name(raw_url: str) -> str:
    """Derive a clone directory only from the repository path."""
    value = raw_url.strip()
    if not value:
        return ""
    if "://" in value:
        try:
            repository_path = urlsplit(value).path
        except ValueError:
            return ""
    else:
        repository_path = value.split("?", 1)[0].split("#", 1)[0]
    tail = repository_path.rstrip("/").rsplit("/", 1)[-1]
    if ":" in tail:
        tail = tail.rsplit(":", 1)[-1]
    return re.sub(r"\.git$", "", tail, flags=re.IGNORECASE).strip()
