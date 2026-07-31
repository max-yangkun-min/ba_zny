"""Wire-format snapshots per dialect.

These assert protocol invariants, not "can the model answer": tool call pairing,
where reasoning is replayed, which max_tokens field is used, and that turning
thinking off really removes the thinking parameters. Each dialect gets the same
three shapes — first turn, tool continuation, thinking off — because that is
where dialects actually diverge.
"""

from __future__ import annotations

from typing import Any

import pytest

from blade_agent.host.llm import LLMProfile
from blade_agent.host.llm.client import _build_request_kwargs, _resolve_dialect_for
from blade_agent.host.llm.messages import prepare_messages_for_request
from blade_agent.host.llm.repair import validate_invariants

TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "read_file",
            "description": "Read a file",
            "parameters": {"type": "object", "properties": {"path": {"type": "string"}}},
        },
    }
]

FIRST_TURN = [{"role": "user", "content": "读一下 package.json"}]

TOOL_CONTINUATION = [
    {"role": "user", "content": "读一下 package.json"},
    {
        "role": "assistant",
        "content": "",
        "_reasoning": "我需要先看看这个文件",
        "tool_calls": [
            {
                "id": "call_abc",
                "type": "function",
                "function": {"name": "read_file", "arguments": '{"path":"package.json"}'},
            }
        ],
    },
    {"role": "tool", "tool_call_id": "call_abc", "content": '{"packageManager":"npm"}'},
]

DIALECT_CASES = [
    ("deepseek-official", "https://api.deepseek.com/v1", "deepseek-chat"),
    ("zai-glm", "https://api.z.ai/api/paas/v4", "glm-4.7"),
    ("openrouter", "https://openrouter.ai/api/v1", "z-ai/glm-4.7"),
    ("qwen-thinking", "https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen3-max"),
]


def _build(
    dialect: str,
    api_base: str,
    model: str,
    messages: list[dict[str, Any]],
    *,
    enable_thinking: bool = True,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    profile = LLMProfile(
        model=model,
        api_base=api_base,
        dialect=dialect,
        enable_thinking=enable_thinking,
        supports_vision=False,
    )
    resolution = _resolve_dialect_for(profile, supports_vision=False)
    prepared = prepare_messages_for_request(messages, resolution.compat)
    kwargs, options = _build_request_kwargs(profile, prepared, TOOLS, resolution.compat)
    body = {**kwargs, **(options.get("extra_body") or {})}
    return body, prepared


@pytest.mark.parametrize(("dialect", "api_base", "model"), DIALECT_CASES)
def test_first_turn_body_shape(dialect: str, api_base: str, model: str) -> None:
    body, prepared = _build(dialect, api_base, model, FIRST_TURN)

    assert body["model"] == model
    assert body["stream"] is True
    assert body["tools"] == TOOLS
    # 默认不发送 tool_choice：部分服务的思考模式会直接拒绝。
    assert "tool_choice" not in body
    assert validate_invariants(prepared) == []


@pytest.mark.parametrize(("dialect", "api_base", "model"), DIALECT_CASES)
def test_tool_continuation_keeps_the_call_result_pair(
    dialect: str,
    api_base: str,
    model: str,
) -> None:
    _, prepared = _build(dialect, api_base, model, TOOL_CONTINUATION)

    assert [item["role"] for item in prepared] == ["user", "assistant", "tool"]
    assert prepared[1]["tool_calls"][0]["id"] == "call_abc"
    assert prepared[2]["tool_call_id"] == "call_abc"
    # 带 tool_calls 的 assistant content 必须是空串而不是 null。
    assert prepared[1]["content"] == ""
    assert validate_invariants(prepared) == []


@pytest.mark.parametrize(("dialect", "api_base", "model"), DIALECT_CASES)
def test_thinking_off_removes_every_thinking_parameter(
    dialect: str,
    api_base: str,
    model: str,
) -> None:
    body, _ = _build(dialect, api_base, model, FIRST_TURN, enable_thinking=False)

    assert body.get("thinking", {}).get("type") != "enabled"
    assert body.get("reasoning", {}).get("effort") != "medium"
    assert body.get("enable_thinking") is not True
    assert body.get("reasoning_effort") in (None, "none")


def test_deepseek_replays_reasoning_content_on_tool_turns() -> None:
    """有工具调用时，DeepSeek 要求从触发调用的那条 assistant 起回传推理。"""
    _, prepared = _build(
        "deepseek-official", "https://api.deepseek.com/v1", "deepseek-chat", TOOL_CONTINUATION
    )

    assert prepared[1]["reasoning_content"] == "我需要先看看这个文件"


def test_deepseek_uses_the_legacy_max_tokens_field() -> None:
    profile = LLMProfile(
        model="deepseek-chat",
        api_base="https://api.deepseek.com/v1",
        dialect="deepseek-official",
        max_tokens=8192,
        supports_vision=False,
    )
    resolution = _resolve_dialect_for(profile, supports_vision=False)

    kwargs, _ = _build_request_kwargs(profile, [], None, resolution.compat)

    assert kwargs["max_tokens"] == 8192
    assert "max_completion_tokens" not in kwargs


def test_zai_asks_for_preserved_thinking() -> None:
    body, _ = _build("zai-glm", "https://api.z.ai/api/paas/v4", "glm-4.7", FIRST_TURN)

    # clear_thinking=false 表示保留推理，而不是每轮清空。
    assert body["thinking"] == {"type": "enabled", "clear_thinking": False}


def test_openrouter_replays_reasoning_details_verbatim() -> None:
    messages = [
        *TOOL_CONTINUATION[:1],
        {
            **TOOL_CONTINUATION[1],
            "_reasoning_details": [{"type": "reasoning.text", "text": "签名块"}],
        },
        TOOL_CONTINUATION[2],
    ]
    _, prepared = _build(
        "openrouter", "https://openrouter.ai/api/v1", "z-ai/glm-4.7", messages
    )

    # 加密/签名块必须原样回传，不能由可读文本重新构造。
    assert prepared[1]["reasoning_details"] == [{"type": "reasoning.text", "text": "签名块"}]


def test_cross_dialect_handoff_stays_sendable() -> None:
    """换模型继续同一会话：历史仍然必须能发出去。"""
    for dialect, api_base, model in DIALECT_CASES:
        _, prepared = _build(dialect, api_base, model, TOOL_CONTINUATION)
        assert validate_invariants(prepared) == [], dialect


def test_interrupted_history_is_sendable_in_every_dialect() -> None:
    interrupted = TOOL_CONTINUATION[:2]  # 工具结果丢了

    for dialect, api_base, model in DIALECT_CASES:
        _, prepared = _build(dialect, api_base, model, interrupted)
        assert validate_invariants(prepared) == [], dialect
        assert prepared[-1]["role"] == "tool", dialect
