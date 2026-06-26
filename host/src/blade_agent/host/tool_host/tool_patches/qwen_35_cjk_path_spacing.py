"""Fix CJK-Latin spurious spacing in file paths for Qwen 3.5.

Qwen 3.5 inserts typographic spaces between CJK and Latin/digit characters
when generating file paths (e.g. ``我的 china2026 北京`` instead of
``我的china2026北京``).

Two entry points:
- ``fix_quoted_paths``: for bash commands — fixes quoted strings containing ``/``
- ``fix_path``: for standalone path parameters (file_path, path, etc.)

Safety rule: only skip the fix when the **original** (with spaces) path already
exists on disk — that proves the spaces are genuine.  In all other cases
(fixed path exists, neither exists, etc.) apply the fix.
"""

from __future__ import annotations

import logging
import os
import re

logger = logging.getLogger(__name__)

_CJK_CHAR = r"[\u4e00-\u9fff\u3400-\u4dbf\u3000-\u303f\uff00-\uffef]"
_LATIN_CHAR = r"[a-zA-Z0-9]"

_CJK_SPACE_LATIN = re.compile(rf"({_CJK_CHAR}) +({_LATIN_CHAR})")
_LATIN_SPACE_CJK = re.compile(rf"({_LATIN_CHAR}) +({_CJK_CHAR})")

# Matches single- or double-quoted strings that contain '/' (likely paths)
_QUOTED_PATH_RE = re.compile(r""""[^"]*[/][^"]*"|'[^']*[/][^']*'""")


def _fix_cjk_latin_spacing(text: str) -> str:
    """Remove spurious spaces between CJK and Latin/digit characters."""
    text = _CJK_SPACE_LATIN.sub(r"\1\2", text)
    text = _LATIN_SPACE_CJK.sub(r"\1\2", text)
    return text


def _should_fix(orig: str, cwd: str | None) -> bool:
    """Return True unless the original path (with spaces) exists on disk."""
    abs_orig = os.path.join(cwd, orig) if cwd and not os.path.isabs(orig) else orig
    return not os.path.exists(abs_orig)


def fix_quoted_paths(command: str, cwd: str | None = None) -> str:
    """Fix CJK-Latin spacing in quoted path strings within a bash command."""

    def _replace(m: re.Match[str]) -> str:
        full = m.group(0)
        quote_char = full[0]
        inner = full[1:-1]
        fixed = _fix_cjk_latin_spacing(inner)
        if fixed == inner:
            return full
        if not _should_fix(inner, cwd):
            return full
        logger.warning("[PATH-PATCH] quoted path: %r -> %r", inner, fixed)
        return f"{quote_char}{fixed}{quote_char}"

    return _QUOTED_PATH_RE.sub(_replace, command)


def fix_path(path: str, cwd: str | None = None) -> str:
    """Fix CJK-Latin spacing in a standalone file path parameter."""
    fixed = _fix_cjk_latin_spacing(path)
    if fixed == path:
        return path
    if not _should_fix(path, cwd):
        return path
    logger.warning("[PATH-PATCH] path: %r -> %r", path, fixed)
    return fixed
