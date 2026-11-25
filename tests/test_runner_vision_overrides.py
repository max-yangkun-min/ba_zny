"""Keep runner image policy aligned with the existing Python override lifetime."""

from dataclasses import replace
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess
import sys

import pytest

from blade_agent.host.llm import model_capabilities as capabilities
from blade_agent.host.llm.config import LLMProfile
from blade_agent.server.routes.internal_runner import _runner_provider


@pytest.fixture(autouse=True)
def reset_overrides():
    capabilities.clear_model_capability_overrides()
    yield
    capabilities.clear_model_capability_overrides()


def test_vision_override_epoch_is_stable_and_marking_does_not_rotate_it():
    epoch = capabilities.get_model_vision_override_epoch("https://provider.test/v1", "vision")
    assert len(epoch) == 32
    for _ in range(3):
        assert capabilities.get_model_vision_override_epoch("https://provider.test/v1/", " vision ") == epoch
    capabilities.mark_model_text_only("https://provider.test/v1/", " vision ")
    assert capabilities.is_model_marked_text_only("https://provider.test/v1", "vision")
    assert capabilities.get_model_vision_override_epoch("https://provider.test/v1", "vision") == epoch


def test_model_reset_rotates_only_the_normalized_endpoint_model():
    targets = [
        ("https://one.test/v1", "vision"),
        ("https://one.test/v1", "other"),
        ("https://two.test/v1", "vision"),
    ]
    before = {target: capabilities.get_model_vision_override_epoch(*target) for target in targets}
    for target in targets:
        capabilities.mark_model_text_only(*target)
    capabilities.clear_model_text_only_override("https://one.test/v1/", " vision ")
    assert capabilities.get_model_vision_override_epoch(*targets[0]) != before[targets[0]]
    assert not capabilities.is_model_marked_text_only(*targets[0])
    for target in targets[1:]:
        assert capabilities.get_model_vision_override_epoch(*target) == before[target]
        assert capabilities.is_model_marked_text_only(*target)


def test_reset_rotates_epoch_without_a_python_negative_observation():
    target = ("https://provider.test/v1", "vision")
    before = capabilities.get_model_vision_override_epoch(*target)
    capabilities.clear_model_text_only_override(*target)
    after = capabilities.get_model_vision_override_epoch(*target)
    assert after != before
    assert capabilities.get_model_vision_override_epoch(*target) == after


def test_global_reset_rotates_default_and_model_epochs():
    targets = [("https://provider.test/v1", "one"), ("https://provider.test/v1", "two")]
    capabilities.clear_model_text_only_override(*targets[0])
    before = {target: capabilities.get_model_vision_override_epoch(*target) for target in targets}
    for target in targets:
        capabilities.mark_model_text_only(*target)
    capabilities.clear_model_capability_overrides()
    for target in targets:
        assert capabilities.get_model_vision_override_epoch(*target) != before[target]
        assert not capabilities.is_model_marked_text_only(*target)


@pytest.mark.process
def test_default_epochs_keep_the_legacy_python_worker_scope():
    """Independent workers retain their own stable default override lifetime."""
    script = """
import json
from blade_agent.host.llm.model_capabilities import get_model_vision_override_epoch
targets = [("https://one.test/v1", "vision"), ("https://two.test/v1", "other")]
print(json.dumps([[get_model_vision_override_epoch(*target) for target in targets]
                  for _ in range(4)]))
"""
    root = Path(__file__).resolve().parents[1]
    env = {
        **os.environ,
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONPATH": os.pathsep.join(str(root / part / "src") for part in ("core", "host")),
    }

    def read_worker(_index):
        result = subprocess.run(
            [sys.executable, "-c", script], cwd=root, env=env,
            capture_output=True, text=True, timeout=20,
        )
        assert result.returncode == 0, result.stderr
        return json.loads(result.stdout)

    with ThreadPoolExecutor(max_workers=2) as workers:
        first, second = workers.map(read_worker, range(2))
    for readings in (first, second):
        assert readings == [readings[0]] * 4
        assert readings[0][0] == readings[0][1]
    assert first[0][0] != second[0][0]


@pytest.mark.parametrize("model", ["deepseek-v4-pro", "DEEPSEEK/DeepSeekV4-flash"])
def test_runner_provider_keeps_name_guard_for_unresolved_capabilities(model):
    profile = LLMProfile(model=model, supports_vision=True, model_capabilities_resolved=False)
    assert _runner_provider(profile)["supports_vision"] is False


@pytest.mark.parametrize("model", ["deepseek-v4-pro", "DEEPSEEK/DeepSeekV4-flash"])
def test_runner_provider_honors_resolved_capability_over_name_guard(model):
    """A resolved answer (catalogue or user settings) wins over the name guess.

    Otherwise a user-added vision model whose name happens to match a known
    text-only family is silently downgraded: the picker and attachments treat it
    as image-capable while Read refuses, with no visible reason.
    """
    profile = LLMProfile(model=model, supports_vision=True, model_capabilities_resolved=True)
    assert _runner_provider(profile)["supports_vision"] is True


def test_runner_provider_still_refuses_resolved_text_only_model():
    profile = LLMProfile(model="deepseek-v4-pro", supports_vision=False, model_capabilities_resolved=True)
    assert _runner_provider(profile)["supports_vision"] is False


def test_runner_provider_freezes_image_policy_and_reset_epoch():
    profile = LLMProfile(
        model="vision", api_base="https://provider.test/v1", api_key="private-marker",
        supports_vision=True, model_capabilities_resolved=True,
    )
    original = _runner_provider(profile)
    epoch = original["vision_override_epoch"]
    assert original["supports_vision"] is True
    assert epoch == capabilities.get_model_vision_override_epoch(profile.api_base, profile.model)
    assert _runner_provider(replace(profile, supports_vision=False))["supports_vision"] is False
    capabilities.mark_model_text_only(profile.api_base, profile.model)
    rejected = _runner_provider(profile)
    assert rejected["supports_vision"] is False
    assert rejected["vision_override_epoch"] == epoch
    capabilities.clear_model_text_only_override(profile.api_base, profile.model)
    restored = _runner_provider(profile)
    assert restored["supports_vision"] is True
    assert restored["vision_override_epoch"] != epoch
    assert original["supports_vision"] is True
    assert original["vision_override_epoch"] == epoch
    assert "private-marker" not in str(restored)
    assert profile.api_base not in str(restored)


@pytest.mark.parametrize("auth_mode", ["auto", "current_user", "fixed_key", "none"])
def test_runner_provider_freezes_only_auth_mode_for_safe_guidance(auth_mode):
    provider = _runner_provider(LLMProfile(
        model="vision", model_auth_mode=auth_mode,
        api_key="private-marker", api_base="https://provider.test/v1",
    ))
    assert provider["model_auth_mode"] == auth_mode
    assert "private-marker" not in str(provider)
    assert "https://provider.test/v1" not in str(provider)
