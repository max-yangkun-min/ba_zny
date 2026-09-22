"""Extract `_meta.ui` from tool outputs (see docs/specs/260417-meta-ui-revival)."""

from __future__ import annotations

import json
from typing import Any

from ._tool_meta_scan import collect_meta_candidates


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
    """Scan top-level / .result / .data / Bash `output` for `_meta.ui`.

    Returns (sanitized_output, ui_or_None).
    """
    try:
        parsed = json.loads(output)
    except json.JSONDecodeError:
        return output, None
    if not isinstance(parsed, dict):
        return output, None

    candidates = collect_meta_candidates(parsed)
    # The runtime consumes this CLI receipt before normalization. It must not
    # enter model-visible output or persisted messages, including non-UI calls.
    for candidate, writeback in candidates:
        receipt = candidate.get("mcp2cliCall")
        if (
            isinstance(receipt, dict)
            and set(receipt) == {"toolName", "arguments"}
            and _non_empty_string(receipt.get("toolName"))
            and isinstance(receipt.get("arguments"), dict)
        ):
            candidate.pop("mcp2cliCall")
            writeback()

    # Try both aliases independently; the other key may hold business metadata.
    for candidate, writeback in candidates:
        for meta_key in ("_meta", "meta"):
            raw_meta = candidate.get(meta_key)
            if not isinstance(raw_meta, dict):
                continue
            raw_ui = raw_meta.get("ui")
            if not isinstance(raw_ui, dict):
                continue

            resource_html = _non_empty_string(raw_ui.get("resourceHTML"))
            resource_uri = _non_empty_string(raw_ui.get("resourceUri")) or _non_empty_string(raw_ui.get("resourceURI"))
            source_path = _non_empty_string(raw_ui.get("sourcePath"))
            file_preview = raw_ui.get("target") == "preview" and source_path
            if not resource_html and not resource_uri and not file_preview:
                continue

            ui: dict[str, Any] = {
                "target": "inline" if raw_ui.get("target") == "inline" else "preview",
                "height": _positive_int(raw_ui.get("height")) or 240,
            }
            title = _non_empty_string(raw_ui.get("title"))
            if title:
                ui["title"] = title
            if isinstance(raw_ui.get("mcpApp"), dict):
                ui["mcpApp"] = raw_ui["mcpApp"]
            if resource_html:
                ui["resourceHTML"] = resource_html
            elif resource_uri:
                ui["resourceUri"] = resource_uri
            if source_path and (resource_html or file_preview):
                ui["sourcePath"] = source_path

            raw_meta.pop("ui", None)
            if not raw_meta:
                candidate.pop(meta_key, None)
            writeback()
            return json.dumps(parsed, ensure_ascii=False, default=str), ui

    return json.dumps(parsed, ensure_ascii=False, default=str), None
