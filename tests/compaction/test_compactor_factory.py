"""Resolved server profiles are exercised through the real Go compaction HTTP wire.

P9-R1 explicitly replaces the old model-tokenizer factory/cache with provider
usage plus rough estimates. The standalone tokenizer API remains tested here.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import subprocess
from types import SimpleNamespace

import pytest

from blade_agent.host.llm import LLMProfile
from blade_agent.host.orchestrator.runtime_services import RuntimeQueryConfig
from blade_agent.host.sessions.modes import ToolFilter
from blade_agent.host.tokenize.client import TokenizerClient
from blade_agent.server import deps
from blade_agent.server.routes import internal_runner


def test_deepseek_model_ids_resolve_to_expected_tokenizer() -> None:
    assert TokenizerClient._resolve_model_dir("deepseek/deepseek-v4-pro") == "deepseek-v4"
    assert TokenizerClient._resolve_model_dir("DeepSeek-R1") == "qwen3.5"
    assert TokenizerClient.supports_model("deepseek/deepseek-v4-pro") is True
    assert TokenizerClient.supports_model("DeepSeek-R1") is False
    assert TokenizerClient.supports_model("openai/gpt-4o") is False


@pytest.fixture(scope="module")
def wire_binary(tmp_path_factory):
    root = Path(__file__).resolve().parents[2]
    binary = tmp_path_factory.mktemp("compaction-wire") / "wire"
    result = subprocess.run([shutil.which("go") or "go", "build", "-buildvcs=false", "-o", str(binary),
                             "./internal/runner/compaction/testdata/wire"], cwd=root / "ba",
                            capture_output=True, text=True, timeout=90, env=os.environ.copy())
    assert result.returncode == 0, result.stdout + result.stderr
    return binary


@pytest.fixture
def query_provider(monkeypatch, tmp_path):
    registry = SimpleNamespace(list_tools=lambda: [], to_llm_schema=lambda: [],
                               resolve_from_llm=lambda _: None, load_dynamic_tools=lambda _: None)
    monkeypatch.setattr(internal_runner, "build_mode_tool_registry", lambda *args, **kwargs: registry)
    monkeypatch.setattr(deps, "get_session_runtime_index", lambda: SimpleNamespace(get=lambda _: None))
    monkeypatch.setattr(internal_runner, "build_multimodal_policy", lambda *, profile, **kwargs:
                        SimpleNamespace(supports_image_input=profile.supports_vision))
    workspace = SimpleNamespace(host_path=tmp_path, tool_cwd="/workspace", runtime_home="/root", path_namespace="sandbox")
    def resolve(profile, thinking, default_thinking=True):
        default = LLMProfile(model="default", enable_thinking=default_thinking)
        config = SimpleNamespace(model=profile.model, enable_thinking=thinking)
        manager = SimpleNamespace(
            read_mcp_sources=lambda *args, **kwargs: [],
            mode_manager=SimpleNamespace(get_spec=lambda _: SimpleNamespace(tool_filter=ToolFilter(), model_override=None)),
            get_mode=lambda *args, **kwargs: "executing", get_session_config=lambda _: config,
            history_store=lambda _: SimpleNamespace(active_branch=""), history_dir=lambda _: tmp_path,
            artifacts_dir=lambda _: tmp_path / "artifacts", artifacts_display_path=lambda _: Path("/workspace/artifacts"),
            blade_meta_dir=lambda _: tmp_path, bg_logs_dir=lambda _: tmp_path / "bg", runtime_state_display_path=lambda _: Path("/runtime"),
        )
        runtime = SimpleNamespace(_tool_registry=object(), _builtin_skills_resolver=None, _builtin_skills=[],
                                  config=RuntimeQueryConfig(
                                      default_model=profile.model, max_turns=10, compaction_ratio=0.5,
                                  ),
                                  _workspace_context=lambda _: workspace, _resolve_max_turns=lambda _: 10,
                                  _build_prompt=lambda **kwargs: SimpleNamespace(system_prompt="prompt"))
        engine = SimpleNamespace(
            session_manager=manager, runtime_services=runtime, _profile=default,
            get_session=lambda _: SimpleNamespace(user_id="u", disable_tools=(), biz_role_id=None, compaction_ratio=None),
            get_messages=lambda _: [{"kind": "message", "message": {"role": "user", "content": "older input"}}], get_session_solution=lambda _: None,
            resolve_model_profile=lambda model: profile if model else default,
        )
        return internal_runner._run_spec(engine, internal_runner.RunLookup(session_id="s1", user_id="u"))["provider"]
    return resolve


def _wire(binary, provider, *, reject=False):
    result = subprocess.run([str(binary)], input=json.dumps({"provider": provider, "reject": reject}),
                            capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stdout + result.stderr
    return json.loads(result.stdout)


@pytest.mark.process
@pytest.mark.parametrize("dialect,enabled,expected,token_field", [
    ("openai_reasoning_effort", True, {"reasoning_effort": "low"}, "max_completion_tokens"),
    ("openai_reasoning_effort", False, {"reasoning_effort": "none"}, "max_completion_tokens"),
    ("zai_thinking", True, {"thinking": {"type": "enabled", "clear_thinking": False}}, "max_tokens"),
    ("deepseek_thinking", True, {"thinking": {"type": "enabled"}}, "max_tokens"),
    ("qwen_enable_thinking", False, {"enable_thinking": False}, "max_tokens"),
])
def test_compaction_wire_preserves_resolved_thinking_and_profile(query_provider, wire_binary, dialect, enabled, expected, token_field):
    profile = LLMProfile(model="target-model", enable_thinking=True, reasoning_level="low",
                         thinking_request_format=dialect, model_capabilities_resolved=True,
                         context_window=64, context_window_source="configured", max_tokens=321,
                         temperature=0.4, top_p=0.8)
    provider = query_provider(profile, enabled)
    result = _wire(wire_binary, provider)
    assert "error" not in result
    assert len(result["requests"]) == 1
    request = result["requests"][0]
    assert {key: request.get(key) for key in expected} == expected
    assert request["model"] == "target-model"
    assert request[token_field] == 321
    assert ("max_tokens" if token_field == "max_completion_tokens" else "max_completion_tokens") not in request
    assert request["temperature"] == 0.4 and request["top_p"] == 0.8
    assert request["custom_body"] is True
    headers = {key.lower(): value for key, value in result["headers"][0].items()}
    assert headers["x-eval-call-role"] == ["compaction"]
    assert headers["x-eval-session-id"] == ["s1"]
    assert headers["x-eval-agent-id"] == ["main"]
    assert headers["x-eval-agent-kind"] == ["main"]
    assert headers["x-eval-agent-name"] == ["blade_agent"]
    assert headers["x-user-id"] == ["alice"]
    assert headers["session_id"] == headers["x-session-affinity"] == headers["x-session-id"] == ["s1"]
    assert len(headers["x-client-request-id"][0]) == 32
    assert headers["x-custom"] == ["preserved"]
    assert result["original_headers"]["X-Eval-Call-Role"] == "chat"
    summaries = [entry for entry in result["history"] if entry["kind"] == "compaction"]
    assert len(summaries) == 1 and "完成整理" in summaries[0]["message"]["content"]
    assert result["tip"] == summaries[0]["id"]


@pytest.mark.process
@pytest.mark.parametrize("thinking,default_thinking,target_thinking,expected", [
    (True, True, False, "low"), (None, True, False, "low"),
    (False, True, True, "none"), (None, False, True, "none"),
])
def test_compaction_wire_uses_platform_switch_and_target_reasoning_level(query_provider, wire_binary, thinking, default_thinking, target_thinking, expected):
    profile = LLMProfile(model="target-model", enable_thinking=target_thinking, reasoning_level="low",
                         thinking_request_format="openai_reasoning_effort", model_capabilities_resolved=True,
                         context_window=64, context_window_source="configured")
    result = _wire(wire_binary, query_provider(profile, thinking, default_thinking))
    assert result["requests"][0]["reasoning_effort"] == expected


@pytest.mark.process
@pytest.mark.parametrize("message", ["none-rejected", "reasoning-mandatory"])
def test_compaction_rejected_thinking_params_hit_provider_once(query_provider, wire_binary, message):
    profile = LLMProfile(model=message, enable_thinking=False, reasoning_level="low",
                         thinking_request_format="openai_reasoning_effort", model_capabilities_resolved=True, context_window=64)
    result = _wire(wire_binary, query_provider(profile, False), reject=True)
    assert len(result["requests"]) == 1
    assert "error" in result
    # The complete Go operation also owns the old orchestrator manual-failure
    # projection. It may persist failure metadata, never a successful summary.
    failures = [entry for entry in result["history"] if entry["kind"] == "compaction"]
    assert all(entry.get("data", {}).get("status") == "failed" and not entry.get("message") for entry in failures)
    assert failures and "provider-private" not in json.dumps(failures)


@pytest.mark.process
def test_provider_usage_and_rough_budget_replace_factory_tokenizer_cache():
    root = Path(__file__).resolve().parents[2]
    result = subprocess.run([shutil.which("go") or "go", "test", "./internal/runner/compaction", "-run",
                             "^Test(ProviderUsageBaselineCountsOnlyLaterMessages|RoughTokensCountsChineseCharactersLikePython|RoughTokensCountsImageDimensionsWithoutBase64Text)$", "-count=1"],
                            cwd=root / "ba", capture_output=True, text=True, timeout=90, env=os.environ.copy())
    assert result.returncode == 0, result.stdout + result.stderr


def test_compactor_factory_uses_configured_context_window_over_session_metadata(monkeypatch, query_provider):
    from unittest.mock import Mock
    from blade_agent.host import _engine_model_config as models
    discover = Mock(return_value=SimpleNamespace(context_window=lambda _: 1000))
    monkeypatch.setattr(models, "fetch_model_capabilities", discover)
    profile = models._runtime_profile(LLMProfile(model="session-model", backend="openai",
                                                context_window=100, context_window_source="configured"))
    assert query_provider(profile, False)["context_window"] == 100
    discover.assert_not_called()


def test_compactor_factory_uses_session_model_context_window_when_config_is_empty(monkeypatch, query_provider):
    from unittest.mock import Mock
    from blade_agent.host import _engine_model_config as models
    discover = Mock(return_value=SimpleNamespace(context_window=lambda model: 1000 if model == "session-model" else None))
    monkeypatch.setattr(models, "fetch_model_capabilities", discover)
    profile = models._runtime_profile(LLMProfile(model="session-model", backend="openai", context_window=0))
    assert profile.context_window_source == "discovered"
    assert query_provider(profile, False)["context_window"] == 1000
    discover.assert_called_once()
