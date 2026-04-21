"""Unit tests for socketio_handlers internal helpers.

Focus: `_extract_text_from_message` — the what-if prompt path feeds its result
straight into the LLM-visible user_text, so any leakage of Python `repr`
output (list/dict str-cast) or swallowed text fragments is user-visible
corruption.
"""

from __future__ import annotations

from blade_agent.server.socketio_handlers import _extract_text_from_message


def test_string_payload_passthrough() -> None:
    text, carry = _extract_text_from_message("如果改成 200 发呢？")
    assert text == "如果改成 200 发呢？"
    assert carry == []


def test_multipart_text_concatenated() -> None:
    message = [
        {"type": "text", "text": "先看 step3 的结论"},
        {"type": "text", "text": "再把火力改到最大"},
    ]
    text, carry = _extract_text_from_message(message)
    assert text == "先看 step3 的结论\n再把火力改到最大"
    assert carry == []


def test_multipart_text_and_image_separated() -> None:
    image_part = {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAA"}}
    message = [
        {"type": "text", "text": "参考这张图重新推演"},
        image_part,
    ]
    text, carry = _extract_text_from_message(message)
    assert text == "参考这张图重新推演"
    assert carry == [image_part]


def test_non_string_non_list_yields_empty_text() -> None:
    # 防回归：以前是 str(message)，会把 dict/list 的 Python repr 塞进 prompt。
    # 现在这类输入显式返回 ""，调用方自行决定如何处理。
    for bad in [None, 42, {"role": "user", "content": "x"}, True]:
        text, carry = _extract_text_from_message(bad)
        assert text == ""
        assert carry == []


def test_list_with_only_non_text_parts() -> None:
    image_part = {"type": "image_url", "image_url": {"url": "x"}}
    text, carry = _extract_text_from_message([image_part])
    assert text == ""
    assert carry == [image_part]


def test_text_part_with_non_string_value_is_dropped() -> None:
    message = [
        {"type": "text", "text": "ok"},
        {"type": "text", "text": 123},  # malformed: text 不是 str → 丢弃
        {"type": "text"},                # malformed: 无 text 字段 → 丢弃
    ]
    text, carry = _extract_text_from_message(message)
    assert text == "ok"
    assert carry == []
