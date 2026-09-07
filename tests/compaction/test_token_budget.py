from __future__ import annotations

import json

import pytest

from blade_agent.host.sessions.compaction.token_budget import (
    RoughMessageTokenCounter,
    TokenizerMessageTokenCounter,
    estimate_tokens,
    estimate_qwen_image_tokens,
    find_last_usage_baseline,
    rough_estimate,
    sanitize_messages_for_token_count,
    should_compact,
)
from blade_agent.host.sessions.compaction.types import CompactionConfig


class RecordingTokenizer:
    def __init__(self) -> None:
        self.messages: list[dict] | None = None
        self.prompts: list[str] = []

    def count_tokens_from_messages(self, messages, **kwargs) -> int:
        del kwargs
        self.messages = list(messages)
        return 123

    def count_tokens_from_prompt(self, prompt: str) -> int:
        self.prompts.append(prompt)
        return 7


def test_rough_estimate_handles_empty_and_small_messages() -> None:
    assert rough_estimate([]) == 0
    assert rough_estimate([{"role": "user", "content": "hi"}]) > 0


def test_estimate_qwen_image_tokens_uses_32x32_blocks() -> None:
    assert estimate_qwen_image_tokens(512, 512) == 258
    assert estimate_qwen_image_tokens(1, 1) == 3
    assert estimate_qwen_image_tokens(513, 513) == (17 * 17) + 2


def test_rough_estimate_ignores_image_base64_length_for_text_budget() -> None:
    short_payload = "data:image/png;base64,AAAA"
    long_payload = f"data:image/png;base64,{'A' * 20_000}"
    short_message = {
        "role": "tool",
        "content": [
            {"type": "text", "text": "已读取图片"},
            {"type": "image_url", "image_url": {"url": short_payload, "width": 512, "height": 512}},
        ],
    }
    long_message = {
        "role": "tool",
        "content": [
            {"type": "text", "text": "已读取图片"},
            {"type": "image_url", "image_url": {"url": long_payload, "width": 512, "height": 512}},
        ],
    }
    assert rough_estimate([short_message]) == rough_estimate([long_message])


def test_rough_estimate_adds_qwen_image_tokens_from_data_url_size() -> None:
    one_by_one_png = (
        "data:image/png;base64,"
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+X3cAAAAASUVORK5CYII="
    )
    message_with_image = {
        "role": "tool",
        "content": [
            {"type": "text", "text": "已读取图片"},
            {"type": "image_url", "image_url": {"url": one_by_one_png}},
        ],
    }
    message_without_image = {
        "role": "tool",
        "content": [{"type": "text", "text": "已读取图片"}],
    }
    assert rough_estimate([message_with_image]) == rough_estimate(
        [message_without_image]
    ) + estimate_qwen_image_tokens(1, 1)


def test_rough_estimate_skips_image_tokens_when_vision_disabled() -> None:
    message_with_image = {
        "role": "tool",
        "content": [
            {"type": "text", "text": "已读取图片"},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA", "width": 512, "height": 512}},
        ],
    }
    message_without_image = {
        "role": "tool",
        "content": [{"type": "text", "text": "已读取图片"}],
    }
    assert rough_estimate(
        [message_with_image],
        supports_vision=False,
    ) == rough_estimate(
        [message_without_image],
        supports_vision=False,
    )


def test_find_last_usage_baseline_reads_latest_assistant_prompt_tokens() -> None:
    entries = [
        {"kind": "message", "message": {"role": "assistant", "content": "old", "_usage": {"prompt_tokens": 111}}},
        {"kind": "message", "message": {"role": "user", "content": "next"}},
        {"kind": "message", "message": {"role": "assistant", "content": "new", "_usage": {"prompt_tokens": 222}}},
    ]
    assert find_last_usage_baseline(entries) == (222, 2)


def test_estimate_tokens_combines_usage_baseline_and_delta_messages() -> None:
    llm_messages = [
        {"role": "assistant", "content": "已有回复", "_usage": {"prompt_tokens": 320}},
        {"role": "user", "content": "继续处理 host/sessions/history.py"},
    ]
    history_entries = [
        {"kind": "message", "message": llm_messages[0]},
        {"kind": "message", "message": llm_messages[1]},
    ]
    assert estimate_tokens(llm_messages, history_entries=history_entries) == 320 + rough_estimate(
        [llm_messages[1]]
    )


def test_estimate_tokens_includes_context_after_usage_baseline() -> None:
    context_message = {
        "role": "user",
        "content": "Current context snapshot.\n\n" + ("instruction " * 200),
        "_context": True,
    }
    llm_messages = [
        {"role": "assistant", "content": "已有回复", "_usage": {"prompt_tokens": 320}},
        context_message,
    ]
    history_entries = [
        {"kind": "message", "message": llm_messages[0]},
        {"kind": "context", "message": context_message},
    ]

    assert estimate_tokens(llm_messages, history_entries=history_entries) == 320 + rough_estimate(
        [context_message]
    )


def test_tool_call_json_is_not_severely_underestimated() -> None:
    message = {
        "role": "assistant",
        "content": "请调用工具继续处理",
        "tool_calls": [
            {
                "id": "call-1",
                "type": "function",
                "function": {
                    "name": "Edit",
                    "arguments": json.dumps({"path": "host/sessions/history.py", "replace": "x" * 400}),
                },
            }
        ],
    }
    assert rough_estimate([message]) > len(message["content"]) / 4


def test_sanitize_messages_for_token_count_drops_internal_reasoning_details() -> None:
    message = {
        "role": "assistant",
        "content": "done",
        "_reasoning": "think",
        "_reasoning_details": [
            {"type": "reasoning.text", "text": "x" * 10_000, "format": "unknown", "index": 0}
        ],
        "_blocks": [
            {
                "type": "thinking",
                "thinking": "think",
                "details": [
                    {"type": "reasoning.text", "text": "x" * 10_000, "format": "unknown", "index": 0}
                ],
            },
            {"type": "text", "text": "done"},
        ],
        "_usage": {"prompt_tokens": 123},
        "_finish_reason": "stop",
        "_ran_in_parallel": True,
    }

    sanitized = sanitize_messages_for_token_count([message])

    assert sanitized == [{"role": "assistant", "content": "done"}]


def test_rough_estimate_ignores_internal_reasoning_details() -> None:
    small = [{"role": "assistant", "content": "done"}]
    noisy = [
        {
            "role": "assistant",
            "content": "done",
            "_reasoning_details": [
                {"type": "reasoning.text", "text": "x" * 50_000, "format": "unknown", "index": 0}
            ],
            "_blocks": [
                {
                    "type": "thinking",
                    "thinking": "think",
                    "details": [
                        {
                            "type": "reasoning.text",
                            "text": "x" * 50_000,
                            "format": "unknown",
                            "index": 0,
                        }
                    ],
                }
            ],
        }
    ]

    assert rough_estimate(noisy) == rough_estimate(small)


def test_tokenizer_counter_counts_prepared_reasoning_content() -> None:
    tokenizer = RecordingTokenizer()
    counter = TokenizerMessageTokenCounter(
        tokenizer=tokenizer,
        fallback=RoughMessageTokenCounter(),
        model="deepseek/deepseek-v4-pro",
        prepare_messages=lambda messages: [
            {
                **messages[0],
                "reasoning": messages[0]["_reasoning"],
                "reasoning_content": messages[0]["_reasoning"],
            }
        ],
    )

    result = counter.count_messages(
        [
            {
                "role": "assistant",
                "content": "调用工具",
                "_reasoning": "需要先读取文件",
                "_blocks": [{"type": "thinking", "thinking": "需要先读取文件"}],
            }
        ]
    )

    assert result.tokens == 123
    assert tokenizer.messages == [
        {
            "role": "assistant",
            "content": "调用工具",
            "reasoning": "需要先读取文件",
            "reasoning_content": "需要先读取文件",
        }
    ]


def test_tokenizer_counter_adds_image_tokens_to_exact_count() -> None:
    tokenizer = RecordingTokenizer()
    counter = TokenizerMessageTokenCounter(
        tokenizer=tokenizer,
        fallback=RoughMessageTokenCounter(),
        model="deepseek/deepseek-v4-pro",
    )

    result = counter.count_messages(
        [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "看图"},
                    {"type": "image_url", "image_url": {"url": "https://example.com/a.png"}},
                ],
            }
        ]
    )

    assert result.tokens == 123 + 258
    assert tokenizer.messages == [
        {"role": "user", "content": [{"type": "text", "text": "看图"}]}
    ]


def test_tokenizer_counter_counts_deepseek_tool_call_reasoning_once() -> None:
    tokenizer = RecordingTokenizer()
    counter = TokenizerMessageTokenCounter(
        tokenizer=tokenizer,
        fallback=RoughMessageTokenCounter(),
        model="deepseek/deepseek-v4-pro",
        count_tool_call_reasoning=True,
    )

    result = counter.count_messages(
        [
            {
                "role": "assistant",
                "content": None,
                "tool_calls": [
                    {
                        "id": "call-1",
                        "type": "function",
                        "function": {"name": "Read", "arguments": "{}"},
                    }
                ],
                "reasoning": "需要先读取文件",
                "reasoning_content": "需要先读取文件",
                "reasoning_details": [{"type": "reasoning.text", "text": "需要先读取文件"}],
            },
            {"role": "user", "content": "工具结果之后的下一轮问题"},
        ]
    )

    assert result.tokens == 130
    assert tokenizer.prompts == ["需要先读取文件"]


def test_tokenizer_counter_does_not_double_count_current_tool_call_reasoning() -> None:
    tokenizer = RecordingTokenizer()
    counter = TokenizerMessageTokenCounter(
        tokenizer=tokenizer,
        fallback=RoughMessageTokenCounter(),
        model="deepseek/deepseek-v4-pro",
        count_tool_call_reasoning=True,
    )

    result = counter.count_messages(
        [
            {"role": "user", "content": "读取文件"},
            {
                "role": "assistant",
                "content": None,
                "tool_calls": [
                    {
                        "id": "call-1",
                        "type": "function",
                        "function": {"name": "Read", "arguments": "{}"},
                    }
                ],
                "reasoning": "需要先读取文件",
                "reasoning_content": "需要先读取文件",
            },
        ]
    )

    assert result.tokens == 123
    assert tokenizer.prompts == []


def test_tokenizer_counter_does_not_count_non_tool_reasoning_extra() -> None:
    tokenizer = RecordingTokenizer()
    counter = TokenizerMessageTokenCounter(
        tokenizer=tokenizer,
        fallback=RoughMessageTokenCounter(),
        model="deepseek/deepseek-v4-pro",
        count_tool_call_reasoning=True,
    )

    result = counter.count_messages(
        [
            {
                "role": "assistant",
                "content": "最终答案",
                "reasoning": "普通 assistant reasoning",
            }
        ]
    )

    assert result.tokens == 123
    assert tokenizer.prompts == []


def test_estimate_tokens_falls_back_when_history_is_missing_or_empty() -> None:
    llm_messages = [{"role": "user", "content": "only message"}]
    assert estimate_tokens([], history_entries=None) == 0
    assert estimate_tokens(llm_messages, history_entries=None) == rough_estimate(llm_messages)
    assert estimate_tokens(llm_messages, history_entries=[{"kind": "message", "message": {"role": "user"}}]) == rough_estimate(llm_messages)


def test_estimate_tokens_falls_back_to_visible_context_when_baseline_message_is_not_found() -> None:
    llm_messages = [{"role": "user", "content": "新的上下文"}]
    history_entries = [
        {"kind": "message", "message": {"role": "assistant", "content": "old", "_usage": {"prompt_tokens": 100}}},
        {"kind": "planning_summary", "message": {"role": "user", "content": "<planning-summary>summary</planning-summary>"}},
        {"kind": "compaction", "message": {"role": "user", "content": "<compaction-summary>summary</compaction-summary>"}},
        {"kind": "mode_change", "data": {"from": "executing", "to": "planning"}},
    ]
    assert estimate_tokens(llm_messages, history_entries=history_entries) == rough_estimate(
        llm_messages
    )


def test_estimate_tokens_ignores_usage_baseline_after_archive_rewrites_context() -> None:
    llm_messages = [{"role": "user", "content": "压缩后的上下文"}]
    history_entries = [
        {
            "kind": "message",
            "message": {
                "role": "assistant",
                "content": "压缩前回复",
                "_usage": {"prompt_tokens": 124_637},
            },
        },
        {"kind": "tool_result_archive", "data": {"compaction_id": "compact-1"}},
    ]

    assert estimate_tokens(llm_messages, history_entries=history_entries) == rough_estimate(
        llm_messages
    )


def test_should_compact_respects_enabled_flag_and_threshold() -> None:
    llm_messages = [{"role": "user", "content": "x" * 20_000}]
    assert should_compact(llm_messages, CompactionConfig(ratio=0, context_window=80_000)) is False
    assert should_compact(llm_messages, CompactionConfig(ratio=0.1, context_window=20_000)) is True


def test_should_compact_does_not_overcount_images_when_vision_disabled() -> None:
    llm_messages = [
        {
            "role": "tool",
            "content": [
                {"type": "text", "text": "已读取图片"},
                {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA", "width": 512, "height": 512}},
            ],
        }
    ]
    assert (
        should_compact(
            llm_messages,
            CompactionConfig(ratio=0.1, context_window=800, supports_vision=False),
        )
        is False
    )


def test_compaction_config_validation_and_saved_ratio() -> None:
    with pytest.raises(ValueError):
        CompactionConfig(ratio=1.0)
    with pytest.raises(ValueError):
        CompactionConfig(context_window=0)
    result = CompactionConfig(ratio=0.5, context_window=80_000)
    assert result.trigger_threshold == 40_000


def test_empty_usage_delta_does_not_prepare_a_synthetic_request(caplog) -> None:
    from copy import deepcopy

    from blade_agent.host.llm.compat import DEFAULT_COMPAT
    from blade_agent.host.llm.messages import prepare_messages_for_request

    tokenizer = RecordingTokenizer()
    prepared_inputs = []

    def prepare(messages):
        prepared_inputs.append(messages)
        return prepare_messages_for_request(messages, DEFAULT_COMPAT)

    counter = TokenizerMessageTokenCounter(
        tokenizer=tokenizer,
        fallback=RoughMessageTokenCounter(),
        prepare_messages=prepare,
    )
    messages = [{"role": "assistant", "content": "done", "_usage": {"prompt_tokens": 321}}]
    entries = [{"kind": "message", "message": messages[0]}]
    original = deepcopy(messages)

    assert estimate_tokens(messages, history_entries=entries, token_counter=counter) == 321
    assert counter.count_messages([]).tokens == 0
    assert prepared_inputs == []
    assert tokenizer.messages is None
    assert messages == original
    assert not caplog.records
