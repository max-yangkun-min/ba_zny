"""Compare real Go request bodies with the retained Python request compiler."""
from __future__ import annotations

from dataclasses import replace
import json
import os
from pathlib import Path
import subprocess

import pytest

from blade_agent.host.llm.client import _build_request_kwargs, _reasoning_fallback, _resolve_dialect_for
from blade_agent.host.llm.config import LLMProfile
from blade_agent.server.routes.internal_runner import _runner_extra_body, _runner_provider

pytestmark = pytest.mark.process


def test_runner_request_body_matches_python_builder(tmp_path):
    messages = [{"role": "user", "content": "fixture input"}]
    tools = [{"type": "function", "function": {"name": "fixture_tool", "parameters": {"type": "object"}}}]
    base = LLMProfile(model="fixture", api_base="http://127.0.0.1", max_tokens=37,
                      enable_thinking=True, thinking_request_format="openai_reasoning_effort", reasoning_level="high")
    profiles = [
        ("default", base),
        ("sampling_zero", replace(base, temperature=0, top_p=0)),
        ("custom_token_field", replace(base, max_tokens_field="max_tokens")),
        ("required_tool", replace(base, tool_choice="required")),
        ("legacy_auto_tool", replace(base, send_tool_choice=True)),
        ("explicit_none_tool", replace(base, tool_choice="none")),
        ("unsupported_tool_choice", replace(base, dialect="deepseek", tool_choice="required")),
        ("stream_usage_disabled", replace(base, supports_stream_usage=False)),
        ("no_token_cap", replace(base, max_tokens=0)),
        ("openrouter", replace(base, api_base="https://openrouter.ai/api/v1", dialect="openrouter", provider_order=["preferred"])),
        ("order_override", replace(base, api_base="https://openrouter.ai/api/v1", provider_order=["preferred"], extra_body={"provider": {"order": ["override"]}})),
        ("non_openrouter_order", replace(base, provider_order=["ignored"])),
        ("admin_overrides", replace(base, extra_body={
            "model": "overridden-model", "messages": [{"role": "user", "content": "administrator fixture"}],
            "tools": [{"type": "function", "function": {"name": "override_tool"}}],
            "stream": True, "temperature": 0.7, "reasoning_effort": "low", "gateway_option": {"value": "fixture"},
        })),
    ]
    cases = []
    for name, profile in profiles:
        compat = _resolve_dialect_for(profile, supports_vision=False).compat
        for with_tools in (False, True):
            selected_tools = tools if with_tools else None
            kwargs, options = _build_request_kwargs(profile, messages, selected_tools, compat)
            cases.append({"name": f"{name}/tools={with_tools}", "provider": _runner_provider(profile),
                          "messages": messages, "tools": selected_tools, "extra_body": _runner_extra_body(profile),
                          "expected": {**kwargs, **options.get("extra_body", {})}})
    for name, profile, advertised in [
        ("implicit_medium", replace(base, reasoning_level=None), "low or high"),
        ("custom_wire", replace(base, reasoning_level="max", reasoning_effort_map={"high": "advanced", "max": "maximum"}), "advanced, maximum"),
        ("rejected_aliases", replace(base, reasoning_level="xhigh", reasoning_effort_map={"high": "high", "xhigh": "max", "max": "max"}), "high, max"),
        ("openrouter_fallback", replace(base, dialect="openrouter", thinking_request_format="openrouter_reasoning", reasoning_level="max"), "low, HIGH. Received: max"),
    ]:
        compat = _resolve_dialect_for(profile, supports_vision=False).compat
        error = "Valid levels: " + advertised
        decision = _reasoning_fallback(profile, Exception(error))
        assert decision is not None
        initial, initial_options = _build_request_kwargs(profile, messages, tools, compat)
        fallback, fallback_options = _build_request_kwargs(profile, messages, tools, compat, decision)
        cases.append({"name": name, "provider": _runner_provider(profile), "messages": messages, "tools": tools,
                      "extra_body": _runner_extra_body(profile), "error_message": error,
                      "initial_expected": {**initial, **initial_options.get("extra_body", {})},
                      "expected": {**fallback, **fallback_options.get("extra_body", {})}})
    fixture = tmp_path / "request-cases.json"
    fixture.write_text(json.dumps(cases), encoding="utf-8")
    result = subprocess.run(
        ["go", "test", "./internal/runner/serverapi", "-run=^TestProviderRequestCompatibilityFixture$", "-count=1", "-v"],
        cwd=Path(__file__).parents[1] / "ba", env={**os.environ, "BLADE_PROVIDER_REQUEST_FIXTURE": str(fixture)},
        capture_output=True, text=True, timeout=120,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert result.stdout.count("--- PASS: TestProviderRequestCompatibilityFixture/") == len(cases)
