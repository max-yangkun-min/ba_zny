from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from blade_agent.host.tool_host.headless import SubmitResultToolProvider
from blade_agent.server.routes._agent_board_runtime import (
    HEADLESS_TASK_OUTPUT_SCHEMA,
    extract_task_outputs,
    task_runtime_summary,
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


def test_terminal_run_failure_overrides_earlier_submit_success(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    events = [
        SimpleNamespace(
            kind="submit_result",
            description="代码已提交",
            err_msg="",
            payload_json=_payload(
                [{"type": "text", "content": "交付说明"}]
            ),
        ),
        SimpleNamespace(
            kind="run_failed",
            description="工作区交接失败",
            err_msg="无法读取 worktree",
            payload_json="",
        ),
    ]
    monkeypatch.setattr(
        "blade_agent.server.routes._agent_board_runtime.sync_task_runtime_events",
        lambda _task: None,
    )
    monkeypatch.setattr(
        "blade_agent.server.deps.get_agent_board_store",
        lambda: SimpleNamespace(
            list_task_events=lambda *_args, **_kwargs: events
        ),
    )
    task = SimpleNamespace(
        id=9,
        project_id=7,
        assignee_type="agent",
        active_run_id=2,
    )

    summary = task_runtime_summary(task)

    assert summary["runtime_state"] == "error"
    assert summary["runtime_description"] == "工作区交接失败"
    assert summary["runtime_err_msg"] == "无法读取 worktree"
    assert summary["outputs"] == [
        {"type": "text", "content": "交付说明"}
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
