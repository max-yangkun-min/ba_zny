"""Shared candidate enumeration for `_meta` extraction.

Tool outputs may carry `_meta` at the top level, under `.result` / `.data`
(skill-style payloads), or -- for the Bash tool -- nested inside the `output`
string field as a JSON document. This module yields every dict worth scanning,
each paired with a writeback that re-serializes detached inner dicts (the parsed
`output`) so popping `_meta` actually sticks in the final output.
"""

from __future__ import annotations

import json
from collections.abc import Callable
from typing import Any

MetaCandidate = tuple[dict[str, Any], Callable[[], None]]


def _noop() -> None:
    return None


def collect_meta_candidates(parsed: dict[str, Any]) -> list[MetaCandidate]:
    """Return `(dict, writeback)` pairs to scan for a `_meta` key.

    Base dicts (`parsed`, `.result`, `.data`) share references with `parsed`,
    so re-serializing `parsed` already reflects any pop -- their writeback is a
    no-op. The Bash tool nests its real stdout inside the `output` string field;
    we parse that into a detached inner dict, so its writeback serializes the
    mutated dict back into `output`.
    """
    base_dicts: list[dict[str, Any]] = [parsed]
    for key in ("result", "data"):
        nested = parsed.get(key)
        if isinstance(nested, dict):
            base_dicts.append(nested)

    candidates: list[MetaCandidate] = []
    for base in base_dicts:
        candidates.append((base, _noop))

        raw_output = base.get("output")
        if not isinstance(raw_output, str):
            continue
        try:
            inner = json.loads(raw_output)
        except json.JSONDecodeError:
            continue
        if not isinstance(inner, dict):
            continue

        def _writeback(b: dict[str, Any] = base, d: dict[str, Any] = inner) -> None:
            b["output"] = json.dumps(d, ensure_ascii=False, default=str)

        candidates.append((inner, _writeback))

    return candidates
