from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest

import blade_agent.host.tokenize.client as tokenizer_client
from blade_agent.host.tokenize.client import TokenizerClient, TokenizerClientConfig


@pytest.fixture(autouse=True)
def _use_existing_test_tokenizer(monkeypatch: pytest.MonkeyPatch) -> None:
    class FakeTokenizer:
        @staticmethod
        def from_file(_path: str) -> FakeTokenizer:
            return FakeTokenizer()

        def encode(self, prompt: str) -> SimpleNamespace:
            return SimpleNamespace(ids=list(range(max(1, len(prompt) // 4))))

    monkeypatch.setattr(
        TokenizerClient,
        "_ensure_tokenizer_json",
        lambda _self, _model_data_dir: Path("tokenizer.json"),
    )
    monkeypatch.setattr(tokenizer_client, "Tokenizer", FakeTokenizer)


def test_deepseek_v4_counts_messages_with_tool_results() -> None:
    client = TokenizerClient(
        TokenizerClientConfig(
            model="deepseek/deepseek-v4-pro",
            enable_thinking=False,
        )
    )
    messages = [
        {"role": "system", "content": "你是一个业务助手。"},
        {"role": "user", "content": "读取项目状态"},
        {
            "role": "assistant",
            "content": None,
            "tool_calls": [
                {
                    "id": "call-1",
                    "type": "function",
                    "function": {"name": "Read", "arguments": "{\"path\":\"README.md\"}"},
                }
            ],
        },
        {"role": "tool", "tool_call_id": "call-1", "content": "项目状态正常"},
        {"role": "user", "content": "总结一下"},
    ]

    prompt = client.build_prompt_from_messages(messages)

    assert client.model_dir == "deepseek-v4"
    assert "<tool_result>项目状态正常</tool_result>" in prompt
    assert client.count_tokens_from_messages(messages) > 0


def test_deepseek_v4_counts_tools_schema() -> None:
    client = TokenizerClient(TokenizerClientConfig(model="deepseek/deepseek-v4-pro"))
    tools = [
        {
            "type": "function",
            "function": {
                "name": "Read",
                "description": "读取文件",
                "parameters": {
                    "type": "object",
                    "properties": {"path": {"type": "string"}},
                    "required": ["path"],
                },
            },
        }
    ]

    detail = client.count_tokens_from_messages_detail(
        [{"role": "user", "content": "读取 README"}],
        tools=tools,
        enable_thinking=False,
    )

    assert detail["prompt_tokens"]["total"] > 0
    assert detail["prompt_tokens"]["tools_tokens"] > 0


def test_deepseek_v4_flattens_user_content_parts() -> None:
    client = TokenizerClient(
        TokenizerClientConfig(
            model="deepseek/deepseek-v4-pro",
            enable_thinking=False,
        )
    )
    messages = [
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "第一段"},
                {"type": "image_url", "image_url": {"url": "data:image/png;base64,abc"}},
                {"type": "text", "text": "第二段"},
            ],
        }
    ]

    prompt = client.build_prompt_from_messages(messages)

    assert "第一段" in prompt
    assert "第二段" in prompt
    assert "[Unsupported image_url]" in prompt
    assert client.count_tokens_from_messages(messages) > 0


def test_deepseek_v4_honors_add_generation_prompt_false() -> None:
    client = TokenizerClient(
        TokenizerClientConfig(
            model="deepseek/deepseek-v4-pro",
            enable_thinking=False,
        )
    )
    messages = [{"role": "user", "content": "hi"}]

    with_generation_prompt = client.build_prompt_from_messages(
        messages,
        add_generation_prompt=True,
        enable_thinking=False,
    )
    without_generation_prompt = client.build_prompt_from_messages(
        messages,
        add_generation_prompt=False,
        enable_thinking=False,
    )

    assert with_generation_prompt.endswith("<｜Assistant｜></think>")
    assert without_generation_prompt == "<｜begin▁of▁sentence｜><｜User｜>hi"


def test_deepseek_v4_uses_config_enable_thinking_default() -> None:
    client = TokenizerClient(
        TokenizerClientConfig(
            model="deepseek/deepseek-v4-pro",
            enable_thinking=False,
        )
    )

    prompt = client.build_prompt_from_messages([{"role": "user", "content": "hi"}])

    assert prompt.endswith("<｜Assistant｜></think>")
    assert "<think>" not in prompt


def test_existing_tokenizer_sha_mismatch_is_rejected(tmp_path) -> None:
    tokenizer_path = tmp_path / "tokenizer.json"
    tokenizer_path.write_bytes(b"not a tokenizer")

    with pytest.raises(ValueError, match="sha256 mismatch"):
        TokenizerClient._validate_tokenizer_file(tokenizer_path, "expected")
