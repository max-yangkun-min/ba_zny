from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

import blade_agent.host._engine_compaction as engine_compaction
from blade_agent.host._engine_compaction import build_compactor_factory
from blade_agent.host.llm import LLMProfile, RuntimeLLMClient
from blade_agent.host.sessions import SessionConfig
from blade_agent.host.sessions.compaction.types import SummarizerError
from blade_agent.host.sessions.compaction.token_budget import rough_estimate
from blade_agent.host.tokenize.client import TokenizerClient

from .conftest import CollectingEventHandler, InMemoryHistoryStore, MessageContextBuilder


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


def test_resolved_deepseek_model_excludes_images_when_exact_count_unavailable(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    route_id = "provider-abc123::deepseek-v4-flash"
    profile = LLMProfile(model="deepseek-v4-flash", supports_vision=True, context_window=128_000)
    monkeypatch.setattr(TokenizerClient, "supports_model", staticmethod(lambda _model: False))
    factory = build_compactor_factory(
        session_manager=FactorySessionManager(tmp_path, SessionConfig(model=route_id)),  # type: ignore[arg-type]
        llm=SimpleNamespace(default_model="fake"),
        profile=LLMProfile(model="fallback"),
        compaction_ratio=0.75,
        event_handler=None,
        profile_resolver=lambda _route_id: profile,
    )
    compactor = factory("session-1")
    messages = [{"role": "user", "content": [
        {"type": "text", "text": "看图"},
        {"type": "image_url", "image_url": {"url": "https://example.test/a.png"}},
    ]}]

    assert compactor._config.supports_vision is False  # noqa: SLF001
    assert compactor._token_counter.count_messages(messages).tokens == rough_estimate(  # noqa: SLF001
        messages, supports_vision=False
    )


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


def _build_factory(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    session_model: str,
    session_thinking: bool | None,
    profile: LLMProfile,
    target_profile: LLMProfile | None = None,
    store: InMemoryHistoryStore | None = None,
) -> tuple[Any, InMemoryHistoryStore]:
    target = target_profile or profile
    # tokenizer 资产是 gitignore 的，没预热过的机器上工厂初始化会失败并把模型名写进
    # 模块级集合。这里换成一次性集合，免得同一个 worker 里的后续用例被这次失败影响。
    monkeypatch.setattr(engine_compaction, "_TOKENIZER_INIT_FAILURE_MODELS", set())

    def resolve(model: str | None) -> LLMProfile:
        return target if model == session_model else profile

    history_store = store or InMemoryHistoryStore()
    if store is None:
        for entry in _history_entries():
            history_store.append(entry, branch_tip=entry.get("parent_id"))
    session_manager = SimpleNamespace(
        index=None,
        history_store=lambda _session_id: history_store,
        context_builder=lambda _session_id: MessageContextBuilder(history_store),
        session_dir=lambda session_id: tmp_path / session_id,
        artifacts_dir=lambda session_id: tmp_path / session_id / ".agent" / "artifacts",
        get_session_config=lambda _session_id: SessionConfig(
            model=session_model, enable_thinking=session_thinking
        ),
    )
    (tmp_path / "session-1").mkdir(parents=True, exist_ok=True)
    factory = build_compactor_factory(
        session_manager=session_manager,
        llm=RuntimeLLMClient(lambda: profile, resolve),
        profile=profile,
        compaction_ratio=0.75,
        event_handler=CollectingEventHandler(),
        profile_resolver=resolve,
    )
    return factory, history_store


def _history_entries() -> list[dict[str, Any]]:
    return [
        {"kind": "message", "message": {"role": "user", "content": "A" * 18_000}},
        {"kind": "message", "message": {"role": "assistant", "content": "B" * 18_000}},
        {"kind": "message", "message": {"role": "tool", "name": "Read", "content": "x" * 5000}},
        {
            "kind": "message",
            "message": {
                "role": "assistant",
                "content": "已有 _usage",
                "_usage": {"prompt_tokens": 52_000},
            },
        },
        {"kind": "message", "message": {"role": "user", "content": "C" * 18_000}},
        {"kind": "message", "message": {"role": "assistant", "content": "D" * 18_000}},
    ]


class _FakeStream:
    def __init__(self, chunks: list[Any]) -> None:
        self._chunks = list(chunks)

    def __aiter__(self) -> _FakeStream:
        self._iter = iter(self._chunks)
        return self

    async def __anext__(self) -> Any:
        try:
            return next(self._iter)
        except StopIteration as exc:
            raise StopAsyncIteration from exc

    async def close(self) -> None:
        pass


def _summary_reply(text: str) -> list[Any]:
    return [
        {"choices": [{"delta": {"content": text}, "finish_reason": None}], "usage": None},
        {"choices": [{"delta": {}, "finish_reason": "stop"}], "usage": None},
    ]


class _WireRecorder:
    """替身 SDK：记录最终请求体与请求头，合并、重试、流解析仍走生产代码。"""

    def __init__(self, replies: list[Any] | None = None) -> None:
        self.requests: list[dict[str, Any]] = []
        self.headers: list[dict[str, str]] = []
        self._replies = list(replies or [])
        self._default_headers: dict[str, str] = {}

    def install(self, monkeypatch: pytest.MonkeyPatch) -> _WireRecorder:
        recorder = self

        class FakeAsyncOpenAI:
            def __init__(self, **kwargs: Any) -> None:
                recorder._default_headers = {
                    str(key).lower(): str(value)
                    for key, value in (kwargs.get("default_headers") or {}).items()
                }
                self.chat = SimpleNamespace(completions=SimpleNamespace())

            async def post(self, path: str, **options: Any) -> _FakeStream:
                del path
                # 每次 POST 记一条，headers 与 requests 按构造对齐；请求头就是
                # _do_stream 交给 SDK 构造函数的 default_headers。
                recorder.headers.append(dict(recorder._default_headers))
                recorder.requests.append(dict(options["body"]))
                reply = (
                    recorder._replies.pop(0)
                    if recorder._replies
                    else _summary_reply("## 用户目标\n- 完成整理")
                )
                if isinstance(reply, BaseException):
                    raise reply
                return _FakeStream(reply)

        monkeypatch.setattr("blade_agent.host.llm.client.AsyncOpenAI", FakeAsyncOpenAI)
        return recorder


async def _run_compaction(factory: Any, store: InMemoryHistoryStore) -> Any:
    compactor = factory("session-1")
    return await compactor.run(
        session_id="session-1",
        branch_tip=store.active_branch,
        cancel_event=asyncio.Event(),
        trigger="manual",
    )


def _proxy_profile(**overrides: Any) -> LLMProfile:
    """现场那种未知代理：人工档位映射与"服务拒绝 effort"同时存在。"""
    fields: dict[str, Any] = {
        "model": "gpt-6-astra",
        "api_base": "https://proxy.example.test/v1",
        "api_key": "test-key",
        "enable_thinking": True,
        "reasoning_level": "low",
        "reasoning_effort_map": {"off": None, "low": "low", "medium": None, "high": None},
        "supports_reasoning_effort": False,
        "model_capabilities_resolved": True,
        "context_window": 80_000,
        "context_window_source": "configured",
    }
    fields.update(overrides)
    return LLMProfile(**fields)


@pytest.mark.parametrize(
    "profile_thinking",
    [True, False],
    ids=["profile-default-on", "profile-default-off"],
)
@pytest.mark.asyncio
async def test_compaction_wire_sends_configured_level_instead_of_none(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    profile_thinking: bool,
) -> None:
    """#2695 现场：压缩曾经固定关闭思考，落成 ``reasoning_effort: none`` 被上游 400。

    会话开着思考时，无论目标 profile 自己默认关还是不关，摘要都按会话走。
    """
    recorder = _WireRecorder().install(monkeypatch)
    factory, store = _build_factory(
        tmp_path,
        monkeypatch,
        session_model="gpt-6-astra",
        session_thinking=True,
        profile=_proxy_profile(enable_thinking=profile_thinking),
    )

    result = await _run_compaction(factory, store)

    assert [request["reasoning_effort"] for request in recorder.requests] == ["low"]
    assert recorder.requests[0]["model"] == "gpt-6-astra"
    _assert_real_summary(store, result)
    assert recorder.headers[0]["x-eval-call-role"] == "compaction"
    assert recorder.headers[0]["x-eval-session-id"] == "session-1"


@pytest.mark.asyncio
async def test_compaction_wire_uses_compaction_target_profile(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """会话没写思考设置时：开关用平台默认 profile，档位用压缩目标模型，不读主模型的档位。

    主聊天没写单轮档位时档位也是从压缩目标 profile 取的（``with_request`` 继承），
    所以这里要求 ``low`` 而不是默认 profile 的 ``high``。
    """
    recorder = _WireRecorder().install(monkeypatch)
    default_profile = LLMProfile(
        model="openai/gpt-5",
        api_base="https://api.example.com/v1",
        api_key="test-key",
        enable_thinking=True,
        reasoning_level="high",
        model_capabilities_resolved=True,
        context_window=80_000,
        context_window_source="configured",
    )
    factory, store = _build_factory(
        tmp_path,
        monkeypatch,
        session_model="gpt-6-astra",
        session_thinking=None,
        profile=default_profile,
        target_profile=_proxy_profile(),
    )

    result = await _run_compaction(factory, store)

    assert recorder.requests[0]["model"] == "gpt-6-astra"
    assert recorder.requests[0]["reasoning_effort"] == "low"
    _assert_real_summary(store, result)


@pytest.mark.asyncio
async def test_compaction_wire_matches_chat_when_session_is_silent(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """会话没写开关时压缩与主聊天同源，不因目标模型 profile 关着思考就退回 none。

    默认 profile 开思考、会话模型 profile 自己关思考、主聊天在这条会话上会发
    ``reasoning_effort: low``；压缩必须发出同一个值，否则就又回到"主聊天正常、
    压缩确定性 400"的形状（#2695）。
    """
    recorder = _WireRecorder().install(monkeypatch)
    factory, store = _build_factory(
        tmp_path,
        monkeypatch,
        session_model="gpt-6-astra",
        session_thinking=None,
        profile=_proxy_profile(enable_thinking=True),
        target_profile=_proxy_profile(enable_thinking=False),
    )

    result = await _run_compaction(factory, store)

    assert recorder.requests[0]["reasoning_effort"] == "low"
    _assert_real_summary(store, result)


@pytest.mark.parametrize(
    ("thinking_request_format", "expected"),
    [
        ("zai_thinking", {"thinking": {"type": "enabled", "clear_thinking": False}}),
        ("deepseek_thinking", {"thinking": {"type": "enabled"}}),
    ],
)
@pytest.mark.asyncio
async def test_compaction_wire_keeps_mandatory_thinking_enabled(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    thinking_request_format: str,
    expected: dict[str, Any],
) -> None:
    """强制思考的方言：会话开着思考时压缩绝不能发 disabled。"""
    recorder = _WireRecorder().install(monkeypatch)
    factory, store = _build_factory(
        tmp_path,
        monkeypatch,
        session_model="glm-5.3-flash",
        session_thinking=True,
        profile=LLMProfile(
            model="glm-5.3-flash",
            api_base="https://open.bigmodel.cn/api/paas/v4",
            api_key="test-key",
            enable_thinking=True,
            thinking_request_format=thinking_request_format,  # type: ignore[arg-type]
            model_capabilities_resolved=True,
            context_window=80_000,
            context_window_source="configured",
        ),
    )

    result = await _run_compaction(factory, store)

    assert {
        key: recorder.requests[0].get(key) for key in expected
    } == expected
    assert "disabled" not in json.dumps(recorder.requests[0], ensure_ascii=False)
    _assert_real_summary(store, result)


@pytest.mark.asyncio
async def test_compaction_wire_keeps_legal_thinking_off(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """模型支持关闭、会话也关着思考时，压缩不能把它强行打开。"""
    recorder = _WireRecorder().install(monkeypatch)
    factory, store = _build_factory(
        tmp_path,
        monkeypatch,
        session_model="qwen3.7-plus",
        session_thinking=False,
        profile=LLMProfile(
            model="qwen3.7-plus",
            api_base="https://dashscope.aliyuncs.com/compatible-mode/v1",
            api_key="test-key",
            enable_thinking=True,
            thinking_request_format="qwen_enable_thinking",
            model_capabilities_resolved=True,
            context_window=80_000,
            context_window_source="configured",
        ),
    )

    result = await _run_compaction(factory, store)

    assert recorder.requests[0]["enable_thinking"] is False
    _assert_real_summary(store, result)


@pytest.mark.parametrize(
    ("session_thinking", "profile_thinking"),
    [(False, True), (None, False)],
    ids=["session-explicitly-off", "silent-session-default-profile-off"],
)
@pytest.mark.asyncio
async def test_compaction_wire_keeps_thinking_off_when_resolved_off(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    session_thinking: bool | None,
    profile_thinking: bool,
) -> None:
    """解析出来的开关是关的时候，压缩就按关发——openai 方言上即 ``reasoning_effort: none``。

    两个 id 各守一条边界：
    - ``session-explicitly-off``：会话自己关着思考，压缩不静默改写用户选择。
    - ``silent-session-default-profile-off``：会话没写开关、平台默认 profile 也关着，
      压缩与主聊天同样落成关闭。

    "关闭思考 ⇒ ``none``" 是 ``compat.py`` 的全局语义（本次不删），所以替身 provider
    不校验参数的两个用例只固定发出去的参数；真实上游拒绝该值时"只打一次"由
    ``test_compaction_rejected_thinking_params_hit_provider_once`` 覆盖。
    """
    recorder = _WireRecorder().install(monkeypatch)
    factory, store = _build_factory(
        tmp_path,
        monkeypatch,
        session_model="gpt-6-astra",
        session_thinking=session_thinking,
        profile=_proxy_profile(enable_thinking=profile_thinking),
    )

    await _run_compaction(factory, store)

    assert recorder.requests[0]["reasoning_effort"] == "none"
    assert len(recorder.requests) == 1


class _RejectingThinkingParams(RuntimeError):
    """现场那种上游 400：正文里带 provider 原文。"""

    def __init__(self, message: str) -> None:
        super().__init__(message)
        self.status_code = 400
        self.body = {"error": {"message": message, "type": "upstream_error"}}


_NONE_REJECTED = (
    "Unsupported value: 'none' is not supported with the 'gpt-6-astra' model. "
    "Supported values are: 'low', 'medium', 'high', 'xhigh', and 'max'."
)
_REASONING_MANDATORY = "Reasoning is mandatory for this endpoint and cannot be disabled"


@pytest.mark.parametrize(
    ("session_model", "message", "marker"),
    [
        ("gpt-6-astra", _NONE_REJECTED, "Unsupported value"),
        ("glm-5.3-flash", _REASONING_MANDATORY, "Reasoning is mandatory"),
    ],
    ids=["none-rejected", "reasoning-mandatory"],
)
@pytest.mark.asyncio
async def test_compaction_rejected_thinking_params_hit_provider_once(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    session_model: str,
    message: str,
    marker: str,
) -> None:
    """上游拒绝思考参数时：只打一次上游、保留 cause、失败事件里不出现 provider 原文。"""
    failure = _RejectingThinkingParams(message)
    # 备了三次同一个失败：摘要层若原样重放，第 2 次仍会拿到失败。
    recorder = _WireRecorder([failure, failure, failure]).install(monkeypatch)
    factory, store = _build_factory(
        tmp_path,
        monkeypatch,
        session_model=session_model,
        session_thinking=False,
        profile=_proxy_profile(model=session_model),
    )

    with pytest.raises(SummarizerError) as excinfo:
        await _run_compaction(factory, store)

    assert len(recorder.requests) == 1
    assert excinfo.value.__cause__ is failure
    assert "after 3 attempts" not in str(excinfo.value)
    assert marker not in str(excinfo.value)
    assert all(entry.get("kind") != "compaction" for entry in store.entries())


def _assert_real_summary(store: InMemoryHistoryStore, result: Any) -> None:
    """成功路径必须落真实摘要，不能退化成截断占位。"""
    entries = store.entries(branch_tip=result.new_branch_tip)
    assert entries[-1]["kind"] == "compaction"
    content = entries[-1]["message"]["content"]
    assert "## 用户目标\n- 完成整理" in content
    assert "早期对话未能生成摘要" not in content
