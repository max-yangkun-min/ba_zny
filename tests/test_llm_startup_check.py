from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest

import blade_agent.core.engine as engine_module
import blade_agent.core.llm as llm_module
from blade_agent.core.config import EngineConfig, LLMProfile
from blade_agent.core.engine import Engine


class _FakeCompletions:
    def __init__(self) -> None:
        self.calls: list[dict] = []

    def create(self, **kwargs):
        self.calls.append(kwargs)
        return {"id": "startup-check"}


class _FakeOpenAI:
    last_instance: "_FakeOpenAI | None" = None

    def __init__(self, **kwargs) -> None:
        self.kwargs = kwargs
        self.completions = _FakeCompletions()
        self.chat = SimpleNamespace(completions=self.completions)
        _FakeOpenAI.last_instance = self


def test_check_llm_startup_uses_chat_completion_probe(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(llm_module, "OpenAI", _FakeOpenAI)

    profile = LLMProfile(
        model="test-model",
        api_base="http://llm.local/v1",
        api_key="test-key",
    )

    llm_module.check_llm_startup(profile)

    assert _FakeOpenAI.last_instance is not None
    assert _FakeOpenAI.last_instance.kwargs["api_key"] == "test-key"
    assert _FakeOpenAI.last_instance.kwargs["base_url"] == "http://llm.local/v1"
    assert _FakeOpenAI.last_instance.completions.calls == [
        {
            "model": "test-model",
            "messages": [{"role": "user", "content": "ping"}],
            "max_tokens": 1,
        }
    ]


def test_check_llm_startup_raises_generic_message_on_failure(
    monkeypatch: pytest.MonkeyPatch,
):
    class _FailingOpenAI:
        def __init__(self, **kwargs) -> None:
            self.chat = SimpleNamespace(
                completions=SimpleNamespace(create=self._create)
            )

        def _create(self, **kwargs):
            raise ValueError("boom")

    monkeypatch.setattr(llm_module, "OpenAI", _FailingOpenAI)

    profile = LLMProfile(
        model="test-model",
        api_base="http://llm.local/v1",
        api_key="test-key",
    )

    with pytest.raises(RuntimeError, match="LLM自检失败"):
        llm_module.check_llm_startup(profile)


def test_engine_init_fails_when_startup_check_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    skills_path = tmp_path / "skills"
    workspace_path = tmp_path / "workspace"
    skills_path.mkdir()
    workspace_path.mkdir()

    monkeypatch.setattr(
        engine_module,
        "check_llm_startup",
        lambda profile: (_ for _ in ()).throw(RuntimeError("LLM自检失败")),
    )

    with pytest.raises(RuntimeError, match="LLM自检失败"):
        Engine(
            skills_path=skills_path,
            workspace_path=workspace_path,
            config=EngineConfig(
                model="test-model",
                api_key="test-key",
                base_url="http://llm.local/v1",
            ),
        )
