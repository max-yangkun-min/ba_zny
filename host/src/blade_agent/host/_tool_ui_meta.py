"""Extract `_meta.ui` from tool outputs (see docs/specs/260417-meta-ui-revival)."""

from __future__ import annotations

import json
from typing import Any


def _non_empty_string(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    stripped = value.strip()
    return stripped or None


def _positive_int(value: Any) -> int | None:
    if not isinstance(value, (int, float)):
        return None
    if value <= 0:
        return None
    return int(value)


def extract_tool_ui_payload(output: str) -> tuple[str, dict[str, Any] | None]:
    """Scan top-level / .result / .data for `_meta.ui`. Returns (sanitized_output, ui_or_None)."""
    try:
        parsed = json.loads(output)
    except json.JSONDecodeError:
        return output, None
    if not isinstance(parsed, dict):
        return output, None

    candidates = [parsed]
    nested_result = parsed.get("result")
    if isinstance(nested_result, dict):
        candidates.append(nested_result)
    nested_data = parsed.get("data")
    if isinstance(nested_data, dict):
        candidates.append(nested_data)

    for candidate in candidates:
        raw_meta = candidate.get("_meta")
        if not isinstance(raw_meta, dict):
            continue
        raw_ui = raw_meta.get("ui")
        if not isinstance(raw_ui, dict):
            continue

        resource_html = _non_empty_string(raw_ui.get("resourceHTML"))
        resource_uri = _non_empty_string(raw_ui.get("resourceUri")) or _non_empty_string(raw_ui.get("resourceURI"))
        if not resource_html and not resource_uri:
            continue

        ui: dict[str, Any] = {
            "target": "inline" if raw_ui.get("target") == "inline" else "preview",
            "height": _positive_int(raw_ui.get("height")) or 240,
        }
        title = _non_empty_string(raw_ui.get("title"))
        if title:
            ui["title"] = title
        if resource_html:
            ui["resourceHTML"] = resource_html
        else:
            ui["resourceUri"] = resource_uri

        raw_meta.pop("ui", None)
        if not raw_meta:
            candidate.pop("_meta", None)
        return json.dumps(parsed, ensure_ascii=False, default=str), ui

    return json.dumps(parsed, ensure_ascii=False, default=str), None
