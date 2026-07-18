from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from typing import Any

import blade_agent.host._engine_compaction as engine_compaction
from blade_agent.host._engine_compaction import build_compactor_factory
from blade_agent.host.llm import LLMProfile
from blade_agent.host.sessions import SessionConfig
from blade_agent.host.tokenize.client import TokenizerClient


class FactoryHistoryStore:
    def entries(self, *, branch_tip: str | None = None) -> list[dict[str, Any]]:
        del branch_tip
        return []


class FactoryContextBuilder:
    def build_llm_context_entries(self, *, branch_tip: str | None = None) -> list[dict[str, Any]]:
        del branch_tip
        return []


class FactorySessionManager:
    def __init__(self, tmp_path: Path, session_config: SessionConfig) -> None:
        self._tmp_path = tmp_path
        self._session_config = session_config
        self._history_store = FactoryHistoryStore()
        self._context_builder = FactoryContextBuilder()

    def history_store(self, session_id: str) -> FactoryHistoryStore:
        del session_id
        return self._history_store

    def context_builder(self, session_id: str) -> FactoryContextBuilder:
        del session_id
        return self._context_builder

    def session_dir(self, session_id: str) -> Path:
        return self._tmp_path / session_id

    def artifacts_dir(self, session_id: str) -> Path:
        return self.session_dir(session_id) / ".agent" / "artifacts"

    def get_session_config(self, session_id: str) -> SessionConfig:
        del session_id
        return self._session_config


class FakeTokenizerClient:
    configs: list[Any] = []
    supports_model = staticmethod(TokenizerClient.supports_model)

    def __init__(self, config: Any) -> None:
        self.configs.append(config)

    def count_tokens_from_messages(self, *args: Any, **kwargs: Any) -> int:
        del args, kwargs
        return 99


def test_deepseek_model_ids_resolve_to_expected_tokenizer() -> None:
    assert TokenizerClient._resolve_model_dir("deepseek/deepseek-v4-pro") == "deepseek-v4"
    assert TokenizerClient._resolve_model_dir("DeepSeek-R1") == "qwen3.5"
    assert TokenizerClient.supports_model("deepseek/deepseek-v4-pro") is True
    assert TokenizerClient.supports_model("DeepSeek-R1") is False
    assert TokenizerClient.supports_model("openai/gpt-4o") is False


def test_compactor_factory_uses_session_model_tokenizer(monkeypatch, tmp_path: Path) -> None:
    FakeTokenizerClient.configs = []
    monkeypatch.setattr(
        "blade_agent.host._engine_compaction.TokenizerClient",
        FakeTokenizerClient,
    )
    session_manager = FactorySessionManager(
        tmp_path,
        SessionConfig(model="deepseek/deepseek-v4-pro", enable_thinking=False),
    )
    factory = build_compactor_factory(
        session_manager=session_manager,  # type: ignore[arg-type]
        llm=SimpleNamespace(default_model="fake"),
        profile=LLMProfile(
            model="qwen/qwen3.5",
            context_window=100,
            enable_thinking=True,
        ),
        compaction_ratio=0.5,
        event_handler=None,
    )

    compactor = factory("session-1")

    assert compactor.should_run([{"role": "user", "content": "x"}]) is True
    assert FakeTokenizerClient.configs[0].model == "deepseek/deepseek-v4-pro"
    assert FakeTokenizerClient.configs[0].enable_thinking is False
    assert compactor._summarizer._llm_config.model == "deepseek/deepseek-v4-pro"  # noqa: SLF001
    assert compactor._summarizer._llm_config.enable_thinking is False  # noqa: SLF001
    assert (
        compactor._summarizer._llm_config.extra_headers["X-Session-ID"]  # noqa: SLF001
        == "session-1"
    )


def test_compactor_factory_uses_configured_context_window_over_session_metadata(
    monkeypatch,
    tmp_path: Path,
) -> None:
    class FixedModels:
        def context_window(self, model: str) -> int | None:
            return 1_000 if model == "deepseek/deepseek-v4-pro" else None

    monkeypatch.setattr(
        "blade_agent.host._engine_compaction.TokenizerClient",
        FakeTokenizerClient,
    )
    monkeypatch.setattr(
        "blade_agent.host.llm.model_capabilities.fetch_model_capabilities",
        lambda **_kwargs: FixedModels(),
    )
    session_manager = FactorySessionManager(
        tmp_path,
        SessionConfig(model="deepseek/deepseek-v4-pro", enable_thinking=False),
    )
    factory = build_compactor_factory(
        session_manager=session_manager,  # type: ignore[arg-type]
        llm=SimpleNamespace(default_model="fake"),
        profile=LLMProfile(
            model="qwen/qwen3.5",
            api_base="https://or.yangl.com.cn/api/v1",
            context_window=100,
            context_window_source="configured",
            enable_thinking=True,
        ),
        compaction_ratio=0.5,
        event_handler=None,
    )

    compactor = factory("session-1")

    assert compactor.should_run([{"role": "user", "content": "x"}]) is True


def test_compactor_factory_uses_session_model_context_window_when_config_is_empty(
    monkeypatch,
    tmp_path: Path,
) -> None:
    class FixedModels:
        def context_window(self, model: str) -> int | None:
            return 1_000 if model == "deepseek/deepseek-v4-pro" else None

    monkeypatch.setattr(
        "blade_agent.host._engine_compaction.TokenizerClient",
        FakeTokenizerClient,
    )
    monkeypatch.setattr(
        "blade_agent.host.llm.model_capabilities.fetch_model_capabilities",
        lambda **_kwargs: FixedModels(),
    )
    session_manager = FactorySessionManager(
        tmp_path,
        SessionConfig(model="deepseek/deepseek-v4-pro", enable_thinking=False),
    )
    factory = build_compactor_factory(
        session_manager=session_manager,  # type: ignore[arg-type]
        llm=SimpleNamespace(default_model="fake"),
        profile=LLMProfile(
            model="qwen/qwen3.5",
            api_base="https://or.yangl.com.cn/api/v1",
            context_window=0,
            enable_thinking=True,
        ),
        compaction_ratio=0.5,
        event_handler=None,
    )

    compactor = factory("session-1")

    assert compactor.should_run([{"role": "user", "content": "x"}]) is False


def test_compactor_factory_falls_back_when_tokenizer_init_fails(monkeypatch, tmp_path: Path) -> None:
    class RaisingTokenizerClient:
        supports_model = staticmethod(TokenizerClient.supports_model)

        def __init__(self, _config: Any) -> None:
            raise FileNotFoundError("missing tokenizer")

    monkeypatch.setattr("blade_agent.host._engine_compaction.TokenizerClient", RaisingTokenizerClient)
    session_manager = FactorySessionManager(
        tmp_path,
        SessionConfig(model="deepseek/deepseek-v4-pro", enable_thinking=None),
    )
    factory = build_compactor_factory(
        session_manager=session_manager,  # type: ignore[arg-type]
        llm=SimpleNamespace(default_model="fake"),
        profile=LLMProfile(
            model="deepseek/deepseek-v4-pro",
            context_window=100_000,
            enable_thinking=True,
        ),
        compaction_ratio=0.5,
        event_handler=None,
    )

    compactor = factory("session-1")

    assert compactor.should_run([{"role": "user", "content": "x"}]) is False


def test_compactor_factory_caches_tokenizer_init_failures(monkeypatch, tmp_path: Path) -> None:
    init_calls = 0

    class RaisingTokenizerClient:
        supports_model = staticmethod(TokenizerClient.supports_model)

        def __init__(self, _config: Any) -> None:
            nonlocal init_calls
            init_calls += 1
            raise FileNotFoundError("missing tokenizer")

    monkeypatch.setattr(engine_compaction, "_TOKENIZER_INIT_FAILURE_MODELS", set())
    monkeypatch.setattr("blade_agent.host._engine_compaction.TokenizerClient", RaisingTokenizerClient)
    session_manager = FactorySessionManager(
        tmp_path,
        SessionConfig(model="deepseek/deepseek-v4-pro", enable_thinking=None),
    )
    factory = build_compactor_factory(
        session_manager=session_manager,  # type: ignore[arg-type]
        llm=SimpleNamespace(default_model="fake"),
        profile=LLMProfile(
            model="deepseek/deepseek-v4-pro",
            context_window=100_000,
            enable_thinking=True,
        ),
        compaction_ratio=0.5,
        event_handler=None,
    )

    factory("session-1")
    factory("session-1")

    assert init_calls == 1


def test_compactor_factory_skips_tokenizer_for_unsupported_model(monkeypatch, tmp_path: Path) -> None:
    FakeTokenizerClient.configs = []
    monkeypatch.setattr(
        "blade_agent.host._engine_compaction.TokenizerClient",
        FakeTokenizerClient,
    )
    session_manager = FactorySessionManager(
        tmp_path,
        SessionConfig(model="openai/gpt-4o", enable_thinking=None),
    )
    factory = build_compactor_factory(
        session_manager=session_manager,  # type: ignore[arg-type]
        llm=SimpleNamespace(default_model="fake"),
        profile=LLMProfile(
            model="openai/gpt-4o",
            context_window=100_000,
            enable_thinking=True,
        ),
        compaction_ratio=0.5,
        event_handler=None,
    )

    compactor = factory("session-1")

    assert compactor.should_run([{"role": "user", "content": "x"}]) is False
    assert FakeTokenizerClient.configs == []
