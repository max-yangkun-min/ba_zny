"""Actual Python RenderHtml results shared with the Go runner's parity test.

Regenerate expected results with: python tests/test_runner_html_render_contract.py
"""

from __future__ import annotations

import asyncio
import hashlib
import json
from pathlib import Path
from typing import Any

import pytest

from blade_agent.core.runtime.types import ToolCallContext
from blade_agent.host.orchestrator.tool_registry_setup import build_mode_tool_registry
from blade_agent.host.sessions.modes import EXECUTING_MODE, PLANNING_MODE
from blade_agent.host.tool_host import BuiltinToolProvider, ToolRegistry
from blade_agent.host.tool_host.html_render import make_html_render_tool_spec

_FIXTURE = (
    Path(__file__).resolve().parents[1]
    / "ba/internal/runner/tools/testdata/html_render_contract.json"
)
_CASES = json.loads(_FIXTURE.read_text(encoding="utf-8"))


def _arguments(case: dict[str, Any]) -> dict[str, Any]:
    args = dict(case["arguments"])
    if "html_repeat" in case:
        args["html"] *= case["html_repeat"]
    return args


async def _result(case: dict[str, Any]) -> dict[str, Any]:
    # No filesystem/runtime is configured: the old implementation is pure.
    result = await BuiltinToolProvider(enable_html_render_tool=True).call_tool(
        "RenderHtml",
        _arguments(case),
        context=ToolCallContext(session_id="s1", loop_name="root", cwd="/unused"),
    )
    assert not result.metadata and not result.extra_content and not result.pause
    payload = json.loads(result.output)
    if "html_repeat" in case and not result.is_error:
        ui = payload["_meta"]["ui"]
        ui["resourceHTML_sha256"] = hashlib.sha256(
            ui.pop("resourceHTML").encode("utf-8")
        ).hexdigest()
    return {"is_error": result.is_error, "payload": payload}


@pytest.mark.asyncio
@pytest.mark.parametrize("case", _CASES, ids=lambda case: case["name"])
async def test_python_render_html_matches_runner_fixture(case: dict[str, Any]) -> None:
    assert await _result(case) == case["result"]


def test_render_html_schema_keeps_supported_dimensions() -> None:
    schema = make_html_render_tool_spec().parameters
    assert set(schema["properties"]) == {
        "description",
        "html",
        "title",
        "target",
        "height",
    }
    assert schema["required"] == ["description", "html"]
    target = schema["properties"]["target"]
    assert target["enum"] == ["inline", "preview"] and target["default"] == "inline"
    height = schema["properties"]["height"]
    assert {key: height[key] for key in ("type", "minimum", "maximum", "default")} == {
        "type": "integer",
        "minimum": 120,
        "maximum": 800,
        "default": 360,
    }


@pytest.mark.parametrize("enabled", [False, True])
@pytest.mark.parametrize(
    "mode", [EXECUTING_MODE, PLANNING_MODE], ids=lambda mode: mode.id
)
def test_render_html_availability_remains_in_frozen_tool_registry(
    enabled, mode
) -> None:
    registry = ToolRegistry()
    registry.register(BuiltinToolProvider(enable_html_render_tool=enabled))
    filtered = build_mode_tool_registry(registry, mode.tool_filter)
    names = {
        item["function"]["name"]: filtered.resolve_from_llm(item["function"]["name"])
        for item in filtered.to_llm_schema()
    }
    assert (names.get("RenderHtml") == "builtin:RenderHtml") == (
        enabled and mode is EXECUTING_MODE
    )


if __name__ == "__main__":
    for case in _CASES:
        case["result"] = asyncio.run(_result(case))
    _FIXTURE.write_text(
        json.dumps(_CASES, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
