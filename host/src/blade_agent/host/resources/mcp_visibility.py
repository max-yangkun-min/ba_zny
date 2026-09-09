"""Shared visibility semantics for model discovery and archived App tools."""

from typing import Any


def tool_visible_to(tool: dict[str, Any], audience: str) -> bool:
    for key in ("_meta", "meta"):
        meta = tool.get(key)
        ui = meta.get("ui") if isinstance(meta, dict) else None
        if isinstance(ui, dict) and "visibility" in ui:
            value = ui["visibility"]
            return (
                isinstance(value, list)
                and all(item in ("app", "model") for item in value)
                and audience in value
            )
    return True
