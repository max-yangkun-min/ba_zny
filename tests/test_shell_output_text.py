from __future__ import annotations

from blade_agent.host.sandbox._shell_output_text import decode_shell_output


def test_decode_utf8_plain() -> None:
    assert decode_shell_output(b"hello") == "hello"


def test_decode_utf8_cjk() -> None:
    assert decode_shell_output("中文".encode("utf-8")) == "中文"


def test_decode_utf8_strips_bom() -> None:
    assert decode_shell_output("\ufeffhi".encode("utf-8")) == "hi"


def test_decode_gbk_when_bytes_are_not_utf8() -> None:
    text = "简体中文控制台"
    raw = text.encode("gbk")
    assert decode_shell_output(raw) == text


def test_decode_gbk_replace_when_stream_has_invalid_tail() -> None:
    raw = "前缀".encode("gbk") + b"\xff\xfe"
    out = decode_shell_output(raw)
    assert "前缀" in out
