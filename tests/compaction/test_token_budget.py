from __future__ import annotations

import json


from blade_agent.host.sessions.compaction.token_budget import (
    estimate_tokens,
    estimate_qwen_image_tokens,
    find_last_usage_baseline,
    rough_estimate,
    sanitize_messages_for_token_count,
)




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
