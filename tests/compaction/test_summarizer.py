from __future__ import annotations

import asyncio

import pytest

from blade_agent.host.llm.errors import ProviderLLMError
from blade_agent.host.sessions.compaction.summarizer import (
    _extract_text,
    _preview_text,
    _stringify_content,
    ARCHIVE_HINT_TEMPLATE,
    SUMMARIZATION_PROMPT,
    SUMMARIZATION_SYSTEM_PROMPT,
    Summarizer,
)
from blade_agent.host.sessions.compaction.types import ArchivedFile, SummarizerError

from .conftest import FakeLLMClient


class _FakeProviderError(RuntimeError):
    """现场那种上游 400：正文里带模型名之类的 provider 原文。"""

    def __init__(self, message: str) -> None:
        super().__init__(message)
        self.status_code = 400
        self.body = {"error": {"message": message}}


@pytest.mark.asyncio
async def test_summarizer_sends_exact_system_prompt_and_user_payload() -> None:
    llm = FakeLLMClient(["## 用户目标\n- 完成任务"])
    summarizer = Summarizer(llm)
    archived = [
        ArchivedFile(
            tool_name="RunSkillTool",
            filename="RunSkillTool-abc123.json",
            relative_path="archive/cmp1/RunSkillTool-abc123.json",
            size_bytes=3456,
        )
    ]
    # 归档规则仅接受 RunSkillTool 的大结果：需要前置 assistant tool_call
    messages = [
        {"role": "user", "content": "请整理 history.py", "_serialize_index": 0},
        {
            "role": "assistant",
            "content": None,
            "tool_calls": [
                {"id": "call-1", "type": "function", "function": {"name": "RunSkillTool", "arguments": "{}"}}
            ],
            "_serialize_index": 1,
        },
        {"role": "tool", "tool_call_id": "call-1", "content": "x" * 12_000, "_serialize_index": 2},
    ]

    await summarizer.summarize(messages, archived, cancel_event=asyncio.Event())

    call = llm.calls[0]
    assert call["messages"][0] == {"role": "system", "content": SUMMARIZATION_SYSTEM_PROMPT}
    expected_payload = (
        "<conversation>\n"
        "[user]\n"
        "请整理 history.py\n"
        "\n"
        "[assistant]\n"
        "<tool_calls>\n"
        "  - RunSkillTool({})\n"
        "</tool_calls>\n"
        "\n"
        "[tool:RunSkillTool]\n"
        "(archived at archive/cmp1/RunSkillTool-abc123.json)\n"
        "</conversation>\n\n"
        f"{SUMMARIZATION_PROMPT}"
        + ARCHIVE_HINT_TEMPLATE.format(
            archive_listing="- `archive/cmp1/RunSkillTool-abc123.json` (RunSkillTool, 3456 bytes)"
        )
    )
    assert call["messages"][1] == {"role": "user", "content": expected_payload}


@pytest.mark.asyncio
async def test_summarizer_does_not_replay_provider_failure() -> None:
    """provider 请求失败由客户端自己重试；摘要层原样重放只会放大成 N 次上游请求。"""
    failure = _FakeProviderError(
        "Unsupported value: 'none' is not supported with the 'gpt-6-astra' model."
    )
    llm = FakeLLMClient([failure, failure, failure])
    summarizer = Summarizer(llm)
    with pytest.raises(SummarizerError) as excinfo:
        await summarizer.summarize(
            [{"role": "user", "content": "内容", "_serialize_index": 0}],
            [],
            cancel_event=asyncio.Event(),
        )
    assert len(llm.calls) == 1
    assert excinfo.value.__cause__ is failure
    # 只打了一次就不能声称重试了三次（#2695 的错误文案要求）。
    assert "after 3 attempts" not in str(excinfo.value)
    assert "gpt-6-astra" not in str(excinfo.value)


@pytest.mark.asyncio
async def test_summarizer_reports_normalized_provider_category() -> None:
    failure = ProviderLLMError("invalid_request", "raw provider body", model="gpt-6-astra")
    llm = FakeLLMClient([failure])
    summarizer = Summarizer(llm)
    with pytest.raises(SummarizerError) as excinfo:
        await summarizer.summarize(
            [{"role": "user", "content": "内容", "_serialize_index": 0}],
            [],
            cancel_event=asyncio.Event(),
        )
    assert len(llm.calls) == 1
    assert "invalid_request" in str(excinfo.value)
    assert "raw provider body" not in str(excinfo.value)


@pytest.mark.asyncio
async def test_summarizer_propagates_cancellation_from_provider() -> None:
    """补丁必须保持的行为：取消立即透传，不被包装成失败。"""
    llm = FakeLLMClient([asyncio.CancelledError()])
    summarizer = Summarizer(llm)
    with pytest.raises(asyncio.CancelledError):
        await summarizer.summarize(
            [{"role": "user", "content": "内容", "_serialize_index": 0}],
            [],
            cancel_event=asyncio.Event(),
        )
    assert len(llm.calls) == 1


@pytest.mark.asyncio
async def test_summarizer_honors_cancel_event_before_call() -> None:
    llm = FakeLLMClient(["unused"])
    summarizer = Summarizer(llm)
    cancel_event = asyncio.Event()
    cancel_event.set()
    with pytest.raises(asyncio.CancelledError):
        await summarizer.summarize(
            [{"role": "user", "content": "内容", "_serialize_index": 0}],
            [],
            cancel_event=cancel_event,
        )
    assert llm.calls == []


@pytest.mark.asyncio
async def test_summarizer_retries_empty_summary_until_non_empty() -> None:
    """补丁必须保持的行为（不是 no-replay 的证据）：内容为空仍有界重试。"""
    llm = FakeLLMClient(["", "   ", "## 用户目标\n- 完成整理"])
    summarizer = Summarizer(llm)
    summary = await summarizer.summarize(
        [{"role": "user", "content": "内容", "_serialize_index": 0}],
        [],
        cancel_event=asyncio.Event(),
    )
    assert summary == "## 用户目标\n- 完成整理"
    assert len(llm.calls) == 3


@pytest.mark.asyncio
async def test_summarizer_treats_empty_response_as_failure() -> None:
    """补丁必须保持的行为（不是 no-replay 的证据）：空摘要重试有界。"""
    llm = FakeLLMClient(["", "", ""])
    summarizer = Summarizer(llm)
    with pytest.raises(SummarizerError):
        await summarizer.summarize(
            [{"role": "user", "content": "内容", "_serialize_index": 0}],
            [],
            cancel_event=asyncio.Event(),
        )
    assert len(llm.calls) == 3


def test_summarizer_helpers_cover_tool_calls_and_non_string_content() -> None:
    summarizer = Summarizer(FakeLLMClient(["unused"]))
    payload = summarizer.build_user_payload(
        [
            {
                "role": "assistant",
                "content": [{"type": "text", "text": "第一行"}, {"type": "text", "text": "第二行"}],
                "tool_calls": [
                    {"function": {"name": "Read", "arguments": {"path": "a" * 200}}},
                    {"function": "ignored"},
                ],
                "_serialize_index": 0,
            },
            {"role": "user", "content": {"path": "host/sessions/history.py"}, "_serialize_index": 1},
        ],
        [],
    )
    assert "<tool_calls>" in payload
    assert "Read(" in payload
    assert "..." in payload
    assert "第一行\n第二行" in payload
    assert '"path": "host/sessions/history.py"' in payload
    assert _stringify_content([{"type": "text", "text": "ok"}]) == "ok"
    assert _preview_text({"path": "x"}) == '{"path": "x"}'
    assert _extract_text({"content": [{"type": "text", "text": "hello"}]}) == "hello"
    assert _extract_text({"content": 123}) == "123"
