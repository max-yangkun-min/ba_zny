"""Dialect resolution as data: suggestion, explicit selection and trace."""

from __future__ import annotations

import pytest

from blade_agent.host.llm import EngineConfig, LLMProfile
from blade_agent.host.llm.client import _build_request_kwargs, _resolve_dialect_for
from blade_agent.host.llm.compat import (
    DIALECT_LABELS,
    DIALECTS,
    DialectMatch,
    DialectResolution,
    OpenAICompat,
    normalize_reasoning_level,
    resolve_dialect,
    suggest_dialect,
)


def test_every_dialect_has_a_business_label() -> None:
    assert set(DIALECTS) == set(DIALECT_LABELS)


@pytest.mark.parametrize(
    ("model", "api_base", "backend", "expected", "matched_by"),
    [
        ("glm-4.7", "https://api.z.ai/api/paas/v4", "", "zai-glm", "base_url"),
        (
            "deepseek-chat",
            "https://api.deepseek.com/v1",
            "",
            "deepseek-official",
            "base_url",
        ),
        ("gpt-5", "https://api.openai.com/v1", "", "openai-reasoning", "base_url"),
        ("gpt-5-chat-latest", "https://api.openai.com/v1", "", "openai", "base_url"),
        (
            "qwen3-max",
            "https://example.internal/v1",
            "sglang",
            "sglang-qwen",
            "backend",
        ),
        ("z-ai/glm-4.7", "https://proxy.internal/v1", "", "zai-glm", "model"),
        # llm-gateway 把 DeepSeek 挂成 ds/…，靠前缀认；否则落到通用 openai，思考模式的工具续轮 400
        (
            "ds/deepseek-v4-flash",
            "http://llm-gateway:8000/v1",
            "",
            "deepseek-official",
            "model",
        ),
        ("some-local-model", "https://proxy.internal/v1", "", "default", "fallback"),
    ],
)
def test_suggest_dialect_reports_dialect_and_evidence(
    model: str,
    api_base: str,
    backend: str,
    expected: str,
    matched_by: str,
) -> None:
    match = suggest_dialect(model, api_base, backend)

    assert match.dialect == expected
    assert match.matched_by == matched_by


def test_explicit_dialect_wins_over_url_guess() -> None:
    # 中转站把 GLM 挂在一个看起来像 OpenAI 的地址下时，管理员的选择必须生效。
    resolution = resolve_dialect(
        "glm-4.7",
        "https://api.openai.com/v1",
        "",
        dialect="zai-glm",
    )

    assert resolution.compat.family == "zai-glm"
    assert resolution.match.matched_by == "explicit"


def test_unknown_explicit_dialect_falls_back_to_suggestion() -> None:
    resolution = resolve_dialect(
        "glm-4.7", "https://api.z.ai/v4", dialect="not-a-dialect"
    )

    assert resolution.match.matched_by == "base_url"
    assert resolution.compat.family == "zai-glm"


def test_dialect_trace_explains_the_decision() -> None:
    trace = resolve_dialect("deepseek-chat", "https://api.deepseek.com/v1").as_trace()

    assert trace["dialect"] == "deepseek-official"
    assert trace["matched_by"] == "base_url"
    assert trace["evidence"] == "api.deepseek.com"
    assert trace["thinking_request_format"] == "deepseek_thinking"
    assert trace["supports_tool_choice"] is False


def test_unprobed_service_gets_conservative_defaults() -> None:
    compat = resolve_dialect("house-model", "https://gateway.internal/v1").compat

    assert compat.family == "default"
    assert compat.thinking_request_format == "none"
    assert compat.thinking_levels == ()


@pytest.mark.parametrize(
    ("level", "expected"),
    [("HIGH", "high"), ("  max ", "max"), ("insane", None), (None, None)],
)
def test_normalize_reasoning_level(level: object, expected: str | None) -> None:
    assert normalize_reasoning_level(level) == expected


def test_reasoning_levels_map_to_provider_values() -> None:
    zai = DIALECTS["zai-glm"]

    # Z.AI 把 low/medium/high 都落到 high，只有 max 独立。
    assert zai.effort_for("low") == "high"
    assert zai.effort_for("max") == "max"
    assert zai.supported_reasoning_levels() == ("low", "medium", "high", "max")


def test_unsupported_level_falls_back_to_nearest_supported() -> None:
    deepseek = DIALECTS["deepseek-official"]

    # 官方只有 high / max；便携策略选 low 时不应直接失败。
    assert deepseek.supported_reasoning_levels() == ("high", "max")
    assert deepseek.effort_for("low") == "high"
    assert deepseek.effort_for("xhigh") == "max"


def test_thinking_params_without_level_keep_the_on_off_semantics() -> None:
    compat = OpenAICompat(thinking_request_format="deepseek_thinking")

    # 没有明确档位时不能凭空发送 effort：代理会拒绝它不认识的取值。
    assert compat.build_thinking_params(True) == ({"thinking": {"type": "enabled"}}, {})


def test_thinking_params_with_level_compile_to_provider_effort() -> None:
    compat = DIALECTS["deepseek-official"]

    extra_body, kwargs = compat.build_thinking_params(True, "max")

    assert extra_body == {"thinking": {"type": "enabled"}}
    assert kwargs == {"reasoning_effort": "max"}


def test_level_off_disables_thinking_even_when_switch_is_on() -> None:
    compat = DIALECTS["zai-glm"]

    extra_body, kwargs = compat.build_thinking_params(True, "off")

    assert extra_body == {"thinking": {"type": "disabled"}}
    assert kwargs == {}


# 「关掉思考」在各方言里是两种不同的请求，配置上必须能区分开，否则界面无法
# 告诉管理员「关」到底关掉了什么，也无法判断「关了还在思考」是不是服务端行为。
_EXPECTED_OFF_MODE: dict[str, str] = {
    # A 类：发送明确的关闭开关，是真关。
    "deepseek-official": "disable",
    "zai-glm": "disable",
    "together": "disable",
    "qwen-thinking": "disable",
    "dashscope-kimi": "disable",
    "sglang-qwen": "disable",
    # B 类：接口仍开着，只要求最低强度，服务端可以合法地继续输出思考。
    "openai-reasoning": "effort_none",
    "openrouter": "effort_none",
    "minimax-m2": "effort_none",
    "kimi-k2.5": "effort_none",
    # C 类：没有可用的开关参数，只能不表态。
    "default": "omit",
    "openai": "omit",
    "moonshot-official": "omit",
}


@pytest.mark.parametrize(("dialect", "mode"), sorted(_EXPECTED_OFF_MODE.items()))
def test_off_mode_classifies_every_dialect(dialect: str, mode: str) -> None:
    assert DIALECTS[dialect].off_mode == mode


def test_effort_none_off_mode_is_reported_as_not_guaranteed() -> None:
    """B 类方言的关只是最低强度，必须能从配置上识别出来。"""
    compat = DIALECTS["openrouter"]

    assert compat.off_mode == "effort_none"
    assert compat.off_supported is True
    assert compat.build_thinking_params(False) == (
        {"reasoning": {"effort": "none"}},
        {},
    )
    # B 类与 A 类发出的字段不同，这是分类的实际价值所在。
    assert compat.build_thinking_params(False) != DIALECTS[
        "deepseek-official"
    ].build_thinking_params(False)


def test_omit_off_mode_sends_nothing_and_is_not_offered_as_supported() -> None:
    """C 类方言无法保证关闭，不应向用户承诺「关」有效。"""
    compat = DIALECTS["default"]

    assert compat.off_mode == "omit"
    assert compat.off_supported is False
    assert compat.build_thinking_params(False) == ({}, {})


def test_unsupported_off_mode_never_sends_an_off_switch() -> None:
    """服务端强制思考时，发送任何关闭参数都只会换来 400。"""
    compat = OpenAICompat(
        thinking_request_format="openrouter_reasoning",
        thinking_off_mode="unsupported",
    )

    assert compat.off_supported is False
    assert compat.build_thinking_params(False) == ({}, {})
    assert compat.build_thinking_params(True, "off") == ({}, {})


def test_explicit_omit_override_is_not_reported_as_off_supported() -> None:
    """显式把关闭方式覆写成 omit 时，不能因为格式本身能关就报告支持。

    否则管理页会提供「关」、请求编译会放行，而 build_thinking_params
    什么都不发，用户以为关了思考。
    """
    compat = OpenAICompat(
        thinking_request_format="deepseek_thinking",
        thinking_off_mode="omit",
    )

    assert compat.off_mode == "omit"
    assert compat.off_supported is False


def test_off_mode_is_surfaced_in_the_decision_trace() -> None:
    compat = DIALECTS["deepseek-official"]
    trace = DialectResolution(
        compat=compat,
        match=DialectMatch("deepseek-official", "base_url", "api.deepseek.com"),
    ).as_trace()

    assert trace["thinking_off_mode"] == "disable"
    assert trace["thinking_off_supported"] is True


def test_request_params_are_runtime_editable() -> None:
    profile = LLMProfile(
        model="glm-4.7",
        api_base="https://gateway.internal/v1",
        dialect="zai-glm",
        reasoning_level="max",
        max_tokens=4096,
        temperature=0.2,
        top_p=0.9,
        extra_body={"custom_proxy_flag": True},
    )
    resolution = _resolve_dialect_for(profile, supports_vision=False)

    kwargs, options = _build_request_kwargs(profile, [], None, resolution.compat)

    # Z.AI 方言用 max_tokens 而不是 max_completion_tokens。
    assert kwargs["max_tokens"] == 4096
    assert kwargs["temperature"] == 0.2
    assert kwargs["top_p"] == 0.9
    assert kwargs["reasoning_effort"] == "max"
    assert options["extra_body"]["custom_proxy_flag"] is True


def test_explicit_max_tokens_field_overrides_the_dialect_default() -> None:
    profile = LLMProfile(
        model="house-model",
        api_base="https://gateway.internal/v1",
        max_tokens=128,
        max_tokens_field="max_completion_tokens",
    )
    resolution = _resolve_dialect_for(profile, supports_vision=False)

    kwargs, _ = _build_request_kwargs(profile, [], None, resolution.compat)

    assert kwargs["max_completion_tokens"] == 128
    assert "max_tokens" not in kwargs


def test_tool_choice_is_not_sent_unless_the_administrator_enables_it() -> None:
    tools = [{"type": "function", "function": {"name": "bash", "parameters": {}}}]
    profile = LLMProfile(model="house-model", api_base="https://gateway.internal/v1")
    resolution = _resolve_dialect_for(profile, supports_vision=False)

    kwargs, _ = _build_request_kwargs(profile, [], tools, resolution.compat)
    assert "tool_choice" not in kwargs

    enabled = _build_request_kwargs(
        LLMProfile(
            model="house-model",
            api_base="https://gateway.internal/v1",
            send_tool_choice=True,
        ),
        [],
        tools,
        resolution.compat,
    )[0]
    assert enabled["tool_choice"] == "auto"


def test_tool_choice_stays_off_for_dialects_that_reject_it() -> None:
    tools = [{"type": "function", "function": {"name": "bash", "parameters": {}}}]
    profile = LLMProfile(
        model="deepseek-chat",
        api_base="https://api.deepseek.com/v1",
        send_tool_choice=True,
    )
    resolution = _resolve_dialect_for(profile, supports_vision=False)

    kwargs, _ = _build_request_kwargs(profile, [], tools, resolution.compat)

    assert "tool_choice" not in kwargs


def test_explicit_tool_choice_and_reasoning_map_reach_request() -> None:
    tools = [{"type": "function", "function": {"name": "bash", "parameters": {}}}]
    profile = LLMProfile(
        model="reasoning-model",
        api_base="https://openrouter.ai/api/v1",
        dialect="openrouter",
        reasoning_level="max",
        reasoning_effort_map={"max": "high"},
        tool_choice="required",
    )
    resolution = _resolve_dialect_for(profile, supports_vision=False)

    kwargs, options = _build_request_kwargs(profile, [], tools, resolution.compat)

    assert kwargs["tool_choice"] == "required"
    assert options["extra_body"]["reasoning"]["effort"] == "high"


def test_manual_reasoning_map_overrides_previous_no_thinking_detection() -> None:
    profile = LLMProfile(
        model="house-model",
        api_base="https://unknown-proxy.example/v1",
        dialect="default",
        enable_thinking=True,
        supports_reasoning_effort=False,
        reasoning_level="high",
        reasoning_effort_map={"high": "high"},
    )

    resolution = _resolve_dialect_for(profile, supports_vision=False)
    kwargs, _ = _build_request_kwargs(profile, [], None, resolution.compat)

    assert resolution.compat.thinking_request_format == "openai_reasoning_effort"
    assert kwargs["reasoning_effort"] == "high"


def test_compat_capability_overrides_are_applied() -> None:
    resolution = _resolve_dialect_for(
        LLMProfile(
            model="house-model",
            supports_developer_role=False,
            supports_reasoning_effort=False,
        ),
        supports_vision=False,
    )

    assert resolution.compat.supports_developer_role is False
    assert resolution.compat.thinking_levels == ()


def test_engine_config_rejects_unknown_dialect_and_level() -> None:
    with pytest.raises(ValueError):
        EngineConfig(model="m", dialect="not-a-dialect")
    with pytest.raises(ValueError):
        EngineConfig(model="m", reasoning_level="insane")


def test_engine_config_parses_extra_body_json_string() -> None:
    config = EngineConfig(model="m", extra_body='{"a": 1}')

    assert config.create_profile().extra_body == {"a": 1}


def test_probe_hint_points_at_the_probe_that_would_have_caught_it() -> None:
    from blade_agent.host.llm.errors import probe_hint_for_error

    hint = probe_hint_for_error(
        "Invalid request: unsupported parameter 'max_completion_tokens'"
    )

    assert "max_tokens 字段名" in hint
    assert "自动测试" in hint


def test_probe_hint_stays_quiet_for_unrelated_errors() -> None:
    from blade_agent.host.llm.errors import probe_hint_for_error

    assert probe_hint_for_error("rate limit exceeded") == ""
