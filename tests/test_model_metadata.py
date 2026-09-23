from __future__ import annotations

from blade_agent.host.llm.config import EngineConfig
from blade_agent.host.llm.client import OpenAICompatLLMClient
from blade_agent.host.llm.config import LLMProfile
from blade_agent.host.llm.model_capabilities import (
    extract_model_capabilities,
    is_known_text_only_model,
)
from blade_agent.host.sessions.compaction.token_budget import (
    RoughMessageTokenCounter,
    TokenizerMessageTokenCounter,
)


def test_deepseek_v4_compaction_uses_text_only_request_payload() -> None:
    class RecordingTokenizer:
        def count_tokens_from_messages(self, messages, **_kwargs):
            self.messages = messages
            return 123

    profile = LLMProfile(
        model="deepseek/deepseek-v4-pro",
        api_base="https://example.test/v1",
        supports_vision=True,
    )
    messages = [
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "看图"},
                {"type": "image_url", "image_url": {"url": "https://example.test/a.png"}},
            ],
        }
    ]
    tokenizer = RecordingTokenizer()
    counter = TokenizerMessageTokenCounter(
        tokenizer=tokenizer,
        fallback=RoughMessageTokenCounter(supports_vision=False),
        model=profile.model,
        prepare_messages=OpenAICompatLLMClient(profile).prepare_history,
    )

    assert is_known_text_only_model(profile.model)
    assert counter.count_messages(messages).tokens == 123
    assert all(
        part.get("type") != "image_url"
        for message in tokenizer.messages
        for part in message["content"]
        if isinstance(part, dict)
    )


def test_extract_model_metadata_from_models_payload() -> None:
    models = extract_model_capabilities(
        {
            "data": [
                {
                    "id": "deepseek/deepseek-v4-pro",
                    "context_length": 1_048_576,
                    "architecture": {
                        "tokenizer": "DeepSeek",
                        "input_modalities": ["text"],
                    },
                    "top_provider": {"context_length": 1_000_000},
                }
            ]
        }
    )

    assert models is not None
    assert models.context_window("deepseek/deepseek-v4-pro") == 1_000_000
    assert models.tokenizer_family("deepseek/deepseek-v4-pro") == "deepseek"
    assert models.supports_image("deepseek/deepseek-v4-pro") is False


def test_extracts_llm2_camel_case_window_and_reasoning_declaration() -> None:
    models = extract_model_capabilities(
        {
            "data": [
                {
                    "id": "qwen3.5-122b",
                    "contextWindow": 131_072,
                    "maxModelLen": 262_144,
                    "reasoning": True,
                    "thinkingLevelMap": {"high": "high"},
                }
            ]
        }
    )

    assert models is not None
    assert models.context_window("qwen3.5-122b") == 131_072
    assert models.supports_reasoning("qwen3.5-122b") is True
    assert models.reasoning_effort_map("qwen3.5-122b") == {"high": "high"}
    assert "xhigh" not in models.reasoning_effort_map("qwen3.5-122b")


def test_model_metadata_resolves_unique_provider_prefixed_model_id() -> None:
    models = extract_model_capabilities(
        {
            "data": [
                {
                    "id": "vllm-local/qwen3.5-122b-int4",
                    "architecture": {"input_modalities": ["text", "image"]},
                }
            ]
        }
    )

    assert models is not None
    assert models.resolve_model_id("qwen3.5-122b-int4") == "vllm-local/qwen3.5-122b-int4"
    assert models.supports_image("qwen3.5-122b-int4") is True


def test_model_metadata_does_not_guess_ambiguous_short_model_id() -> None:
    models = extract_model_capabilities(
        {
            "data": [
                {"id": "provider-a/demo-model", "input_modalities": ["text", "image"]},
                {"id": "provider-b/demo-model", "input_modalities": ["text"]},
            ]
        }
    )

    assert models is not None
    assert models.resolve_model_id("demo-model") is None
    assert models.supports_image("demo-model") is False


def test_engine_config_uses_discovered_context_window(monkeypatch) -> None:
    models = extract_model_capabilities(
        {
            "data": [
                {
                    "id": "deepseek/deepseek-v4-pro",
                    "context_length": 1_048_576,
                    "top_provider": {"context_length": 1_048_576},
                }
            ]
        }
    )
    monkeypatch.setattr("blade_agent.host.llm.config.detect_backend", lambda *_args: "")
    monkeypatch.setattr("blade_agent.host.llm.config.verify_tool_call", lambda *_args: True)
    monkeypatch.setattr(
        "blade_agent.host.llm.model_capabilities.fetch_model_capabilities",
        lambda **_kwargs: models,
    )

    profile = EngineConfig(
        model="deepseek/deepseek-v4-pro",
        base_url="https://or.yangl.com.cn/api/v1",
        context_window=0,
    ).create_profile(probe_service=True)

    assert profile.context_window == 1_048_576
    assert profile.context_window_source == "discovered"


def test_engine_config_explicit_context_window_wins(monkeypatch) -> None:
    def _raise(**_kwargs):
        raise AssertionError("auto discovery should not run")

    monkeypatch.setattr("blade_agent.host.llm.config.detect_backend", lambda *_args: "")
    monkeypatch.setattr("blade_agent.host.llm.config.verify_tool_call", lambda *_args: True)
    monkeypatch.setattr(
        "blade_agent.host.llm.model_capabilities.fetch_model_capabilities",
        _raise,
    )

    profile = EngineConfig(
        model="deepseek/deepseek-v4-pro",
        base_url="https://or.yangl.com.cn/api/v1",
        context_window=128_000,
    ).create_profile(probe_service=True)

    assert profile.context_window == 128_000
    assert profile.context_window_source == "configured"


def test_gateway_profile_does_not_probe_chat_without_user_pat(monkeypatch) -> None:
    def _unexpected_probe(*_args):
        raise AssertionError("gateway chat probe must wait for a session-scoped PAT")

    monkeypatch.setattr("blade_agent.host.llm.config.detect_backend", lambda *_args: "")
    monkeypatch.setattr("blade_agent.host.llm.config.verify_tool_call", _unexpected_probe)

    profile = EngineConfig(
        model="gateway-model",
        base_url="https://gateway.example/v1",
        api_key="",
        context_window=128_000,
    ).create_profile(probe_service=True)

    assert profile.api_key == ""


def test_direct_profile_probes_chat_with_configured_api_key(monkeypatch) -> None:
    captured: list[tuple[str, str, str]] = []
    monkeypatch.setattr("blade_agent.host.llm.config.detect_backend", lambda *_args: "")
    monkeypatch.setattr(
        "blade_agent.host.llm.config.verify_tool_call",
        lambda base_url, model, api_key: captured.append((base_url, model, api_key)) or True,
    )

    EngineConfig(
        model="direct-model",
        base_url="https://provider.example/v1",
        api_key="provider-key",
        context_window=128_000,
    ).create_profile(probe_service=True)

    assert captured == [("https://provider.example/v1", "direct-model", "provider-key")]


def test_engine_config_profile_does_not_probe_by_default(monkeypatch) -> None:
    monkeypatch.setattr(
        "blade_agent.host.llm.config.detect_backend",
        lambda *_args: (_ for _ in ()).throw(AssertionError("backend probe")),
    )
    monkeypatch.setattr(
        "blade_agent.host.llm.config.verify_tool_call",
        lambda *_args: (_ for _ in ()).throw(AssertionError("tool probe")),
    )
    profile = EngineConfig(
        model="direct-model",
        base_url="https://provider.example/v1",
        api_key="provider-key",
    ).create_profile()
    assert profile.backend == ""
