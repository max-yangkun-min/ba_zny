from __future__ import annotations

import json
from pathlib import Path

import pytest

from blade_agent.host.tool_host import (
    BuiltinToolProvider,
)

from ._tool_providers_helpers import (
    CollectingHandler,
    _context,
)


@pytest.mark.asyncio
async def test_builtin_tool_provider_keeps_questions(tmp_path: Path) -> None:
    handler = CollectingHandler()
    provider = BuiltinToolProvider()
    tool_names = [tool.name for tool in provider.list_tools()]

    ask_result = await provider.call_tool(
        "AskUserQuestion",
        {
            "questions": [
                {
                    "question": "继续吗？",
                    "options": [
                        {"label": "继续", "description": "继续执行"},
                        {"label": "停止", "description": "停止执行"},
                    ],
                }
            ]
        },
        context=_context(tmp_path, handler),
    )
    assert tool_names == ["AskUserQuestion"]
    assert json.loads(ask_result.output)["questions"][0]["question"] == "继续吗？"
    assert handler.events == []
