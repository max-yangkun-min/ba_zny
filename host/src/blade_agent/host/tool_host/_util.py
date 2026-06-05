"""Shared helpers for tool-host providers."""

from __future__ import annotations

import os
import re
from contextlib import nullcontext
from pathlib import Path
from typing import Any

from blade_agent.host.paths import to_display_cwd


def activation_scope(runtime_like: Any, session_id: str):
    """Return a context manager that activates the target session when supported."""
    activate = getattr(runtime_like, "activate_session", None)
    if callable(activate):
        return activate(session_id)
    return nullcontext()


def scrub_host_path(msg: str, cwd: str) -> str:
    """Replace occurrences of the host workspace path with the container display path."""
    if not msg:
        return msg

    boundary = r"(?=$|[\\/:\s'\"`\)\]\}\>,.;!?])"
    candidates: list[str] = []
    seen: set[str] = set()
    for value in (cwd, os.path.abspath(cwd), os.path.realpath(cwd)):
        if not value:
            continue
        for candidate in (value, value.rstrip("/\\")):
            if not candidate or candidate in seen:
                continue
            seen.add(candidate)
            candidates.append(candidate)

    scrubbed = msg
    display_cwd = to_display_cwd(Path(cwd))
    for candidate in sorted(candidates, key=len, reverse=True):
        scrubbed = re.sub(
            re.escape(candidate) + boundary,
            display_cwd,
            scrubbed,
            flags=re.IGNORECASE,
        )
    return scrubbed
