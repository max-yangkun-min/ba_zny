"""Tests for the optional builtin RenderHtml tool."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from blade_agent.core.runtime.types import ToolCallContext
from blade_agent.host.llm import EngineConfig
from blade_agent.host.tool_host import BuiltinToolProvider, ToolRegistry


def _context(tmp_path: Path, mode: str = "executing") -> ToolCallContext:
    return ToolCallContext(session_id="s1", loop_name="root", cwd=str(tmp_path), mode=mode)


def _tool_names(provider: BuiltinToolProvider) -> set[str]:
    return {tool.name for tool in provider.list_tools()}


def test_render_html_tool_is_disabled_by_default() -> None:
    provider = BuiltinToolProvider()

    assert "RenderHtml" not in _tool_names(provider)


def test_render_html_tool_uses_builtin_llm_name_when_enabled() -> None:
    registry = ToolRegistry()
    registry.register(BuiltinToolProvider(enable_html_render_tool=True))

    assert registry.resolve_from_llm("RenderHtml") == "builtin:RenderHtml"
    assert registry.resolve_from_llm("builtin:RenderHtml") == "builtin:RenderHtml"


@pytest.mark.asyncio
async def test_render_html_returns_resource_html_with_tailwind(tmp_path: Path) -> None:
    provider = BuiltinToolProvider(enable_html_render_tool=True)

    result = await provider.call_tool(
        "RenderHtml",
        {
            "html": "<main class='p-4'>销售摘要</main>",
            "title": "销售看板",
            "target": "preview",
            "height": 420,
        },
        context=_context(tmp_path),
    )

    assert not result.is_error
    payload = json.loads(result.output)
    ui = payload["_meta"]["ui"]
    assert ui["target"] == "preview"
    assert ui["height"] == 420
    assert ui["title"] == "销售看板"
    assert '<script src="https://cdn.tailwindcss.com"></script>' in ui["resourceHTML"]
    assert "<main class='p-4'>销售摘要</main>" in ui["resourceHTML"]


@pytest.mark.asyncio
async def test_render_html_uses_inline_and_default_height(tmp_path: Path) -> None:
    provider = BuiltinToolProvider(enable_html_render_tool=True)

    result = await provider.call_tool(
        "RenderHtml",
        {"html": "<div>demo</div>"},
        context=_context(tmp_path),
    )

    ui = json.loads(result.output)["_meta"]["ui"]
    assert ui["target"] == "inline"
    assert ui["height"] == 360


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("arguments", "message"),
    [
        ({}, "html 参数必填"),
        ({"html": "<div>x</div>", "target": "modal"}, "target 必须是 inline 或 preview"),
        ({"html": "<div>x</div>", "height": 119}, "height 必须大于等于 120"),
        ({"html": "<div>x</div>", "height": 801}, "height 必须小于等于 800"),
        ({"html": "你" * (200 * 1024)}, "html 不能超过 200KB"),
    ],
)
async def test_render_html_rejects_invalid_arguments(
    tmp_path: Path,
    arguments: dict[str, object],
    message: str,
) -> None:
    provider = BuiltinToolProvider(enable_html_render_tool=True)

    result = await provider.call_tool("RenderHtml", arguments, context=_context(tmp_path))

    assert result.is_error
    assert json.loads(result.output)["error"] == message


@pytest.mark.asyncio
async def test_render_html_rejects_calls_when_disabled(tmp_path: Path) -> None:
    provider = BuiltinToolProvider()

    result = await provider.call_tool(
        "RenderHtml",
        {"html": "<div>demo</div>"},
        context=_context(tmp_path),
    )

    assert result.is_error
    assert json.loads(result.output)["error"] == "RenderHtml 工具未启用"


def test_engine_config_reads_html_render_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BLADE_ENABLE_HTML_RENDER_TOOL", "true")

    config = EngineConfig()

    assert config.enable_html_render_tool is True
