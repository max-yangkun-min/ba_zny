"""Extract `_meta.bridge` from tool outputs."""

from __future__ import annotations

import json
from typing import Any

from ._tool_meta_scan import collect_meta_candidates


def _non_empty_string(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    stripped = value.strip()
    return stripped or None


def _normalize_bridge_item(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, dict):
        return None
    action = _non_empty_string(value.get("action"))
    if action is None:
        return None
    return {"action": action, "payload": value.get("payload")}


def extract_tool_bridge_payload(output: str) -> tuple[str, list[dict[str, Any]] | None]:
    """Scan top-level / .result / .data / Bash `output` for `_meta.bridge`."""
    try:
        parsed = json.loads(output)
    except json.JSONDecodeError:
        return output, None
    if not isinstance(parsed, dict):
        return output, None

    bridges: list[dict[str, Any]] = []
    mutated = False
    for candidate, writeback in collect_meta_candidates(parsed):
        raw_meta = candidate.get("_meta")
        if not isinstance(raw_meta, dict):
            continue
        raw_bridge = raw_meta.get("bridge")
        if isinstance(raw_bridge, dict):
            items = [raw_bridge]
        elif isinstance(raw_bridge, list):
            items = raw_bridge
        else:
            continue

        for item in items:
            normalized = _normalize_bridge_item(item)
            if normalized is not None:
                bridges.append(normalized)

        raw_meta.pop("bridge", None)
        if not raw_meta:
            candidate.pop("_meta", None)
        writeback()
        mutated = True

    if not mutated:
        return json.dumps(parsed, ensure_ascii=False, default=str), None
    return json.dumps(parsed, ensure_ascii=False, default=str), bridges or None
