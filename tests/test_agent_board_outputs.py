from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from blade_agent.host.tool_host.headless import SubmitResultToolProvider
from blade_agent.server.routes._agent_board_runtime import (
    HEADLESS_TASK_OUTPUT_SCHEMA,
    extract_task_outputs,
)


def _payload(outputs: list[object]) -> str:
    return json.dumps({"summary": "完成", "outputs": outputs}, ensure_ascii=False)


def test_extract_task_outputs_only_accepts_supported_types() -> None:
    payload = _payload(
        [
            {"type": "text", "content": "  用户可见结果  "},
            {"type": "link", "url": "http://example.com/result"},
            {"type": "file", "path": "report.pdf"},
            {"type": "text", "content": "  "},
        ]
    )

    assert extract_task_outputs(payload) == [
        {"type": "text", "content": "用户可见结果"}
    ]


def test_extract_task_outputs_does_not_read_unknown_fields_or_guess_urls() -> None:
    payload = json.dumps(
        {
            "summary": "完成，详情见 http://example.com/result",
            "result_url": "http://example.com/ignored",
            "outputs": [{"type": "text", "content": "http://example.com/result"}],
        }
    )

    assert extract_task_outputs(payload) == [
        {"type": "text", "content": "http://example.com/result"}
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("err_msg", ["", "\n"])
async def test_submit_result_rejects_file_output(err_msg: str) -> None:
    provider = SubmitResultToolProvider(HEADLESS_TASK_OUTPUT_SCHEMA)

    result = await provider.call_tool(
        "submit_result",
        {
            "summary": "完成",
            "outputs": [{"type": "file", "path": "report.pdf"}],
            "description": "完成任务",
            "err_msg": err_msg,
        },
        context=SimpleNamespace(),
    )

    assert result.is_error is True
    assert "outputs.0" in result.output


@pytest.mark.asyncio
async def test_submit_result_accepts_text_outputs() -> None:
    provider = SubmitResultToolProvider(HEADLESS_TASK_OUTPUT_SCHEMA)

    result = await provider.call_tool(
        "submit_result",
        {
            "summary": "完成",
            "outputs": [{"type": "text", "content": "结果说明"}],
            "description": "完成任务",
            "err_msg": "",
        },
        context=SimpleNamespace(),
    )

    assert result.is_error is False
