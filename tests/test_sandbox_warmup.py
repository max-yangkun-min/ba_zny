from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace

import pytest

from blade_agent.host._engine_runtime import EngineRuntimeMixin
from blade_agent.host import _engine_runtime as runtime_module
from blade_agent.host.sandbox import SandboxResourceLimits


async def _wait_provider_started(task, started):
    waiter = asyncio.create_task(started.wait())
    try:
        done, _ = await asyncio.wait((task, waiter), timeout=3,
                                     return_when=asyncio.FIRST_COMPLETED)
        if task in done and not started.is_set():
            result = await task
            pytest.fail(f"warmup exited before entering provider: {result!r}")
        assert started.is_set(), "warmup did not reach the provider"
    finally:
        waiter.cancel()
        await asyncio.gather(waiter, return_exceptions=True)


class _SessionManager:
    def __init__(self, root: Path) -> None:
        self.root = root

    def local_user_home(self, user_id: str) -> Path:
        return self.root / user_id

    def user_home_for_user(self, user_id: str) -> None:
        del user_id
        return None

    def register_user_home(self, user_id: str, path: Path) -> None:
        del user_id
        path.mkdir(parents=True, exist_ok=True)


class _WarmupEngine(EngineRuntimeMixin):
    def __init__(self, root: Path) -> None:
        self._runner_daemon_token_resolver = None
        self._user_session_history_paths = lambda _user_id: []
        self._workspace = root
        self._session_manager = _SessionManager(root)
        self._sandbox_builtin_skills_root = root / ".builtin-skills"
        self._config = SimpleNamespace(
            sandbox_image="test-image"
        )
        self._sandbox_limits = SandboxResourceLimits()
        self._network_monitor = SimpleNamespace(current=None)

    def _resolve_user_home_host_path(self, session):  # noqa: ANN001
        del session
        return None

    def _build_user_sandbox_provider(
        self, user_id, *, root, user_home, port_bindings=None, image=None
    ):
        del self, user_id, root, user_home, port_bindings, image
        raise AssertionError("warmup tests must inject a BSS provider fake")


def _patch_provider(monkeypatch: pytest.MonkeyPatch, provider_type: type) -> None:
    def build_provider(
        self,
        user_id,
        *,
        root,
        user_home,
        port_bindings=None,
        image=None,
    ):
        del self, user_id, user_home, port_bindings, image
        return provider_type(root)

    monkeypatch.setattr(_WarmupEngine, "_build_user_sandbox_provider", build_provider)


@pytest.mark.asyncio
async def test_user_warmup_is_singleflight_and_ready_cached(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = 0
    provider_kwargs: dict[str, object] = {}
    started = asyncio.Event()
    release = asyncio.Event()

    class _Provider:
        def __init__(self, *_args, **kwargs) -> None:
            provider_kwargs.update(kwargs)

        async def _ensure_container(self, sandbox_type: str, *, force: bool = False) -> None:
            del force
            nonlocal calls
            assert sandbox_type == "default"
            calls += 1
            started.set()
            await release.wait()

        async def disconnect(self) -> None:
            pass

    _patch_provider(monkeypatch, _Provider)
    engine = _WarmupEngine(tmp_path)
    engine.remember_git_user_name("u1", "张三")

    first = asyncio.create_task(engine.warmup_user_sandbox("u1", source="connect"))
    await _wait_provider_started(first, started)
    second = asyncio.create_task(engine.warmup_user_sandbox("u1", source="chat:send"))
    await asyncio.sleep(0)
    assert calls == 1
    release.set()
    await asyncio.gather(first, second)

    await engine.warmup_user_sandbox("u1", source="connect")
    assert calls == 1
    assert provider_kwargs == {}


@pytest.mark.asyncio
async def test_force_warmup_follows_inflight_normal_warmup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """普通预热已在途时，强制恢复必须等它结束后再真正执行一次 force。"""
    calls: list[bool] = []
    normal_started = asyncio.Event()
    release_normal = asyncio.Event()

    class _Provider:
        def __init__(self, *_args, **_kwargs) -> None:
            pass

        async def _ensure_container(
            self, sandbox_type: str, *, force: bool = False
        ) -> None:
            assert sandbox_type == "default"
            calls.append(force)
            if not force:
                normal_started.set()
                await release_normal.wait()

        async def disconnect(self) -> None:
            pass

    _patch_provider(monkeypatch, _Provider)
    engine = _WarmupEngine(tmp_path)

    normal = asyncio.create_task(engine.warmup_user_sandbox("u1", source="connect"))
    await _wait_provider_started(normal, normal_started)
    forced = asyncio.create_task(
        engine.warmup_user_sandbox("u1", source="browser:self-heal", force=True)
    )
    await asyncio.sleep(0)
    assert calls == [False]

    release_normal.set()
    await asyncio.gather(normal, forced)

    assert calls == [False, True]


@pytest.mark.asyncio
async def test_warmup_failure_is_not_ready_cached(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = 0

    class _Provider:
        def __init__(self, *_args, **_kwargs) -> None:
            pass

        async def _ensure_container(self, sandbox_type: str, *, force: bool = False) -> None:
            del force
            nonlocal calls
            del sandbox_type
            calls += 1
            raise RuntimeError("BSS unavailable")

        async def disconnect(self) -> None:
            pass

    _patch_provider(monkeypatch, _Provider)
    engine = _WarmupEngine(tmp_path)

    with pytest.raises(RuntimeError, match="BSS unavailable"):
        await engine.warmup_user_sandbox("u1")
    with pytest.raises(RuntimeError, match="BSS unavailable"):
        await engine.warmup_user_sandbox("u1")
    assert calls == 2


@pytest.mark.asyncio
async def test_warmup_force_bypasses_ready_cache(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """force=True 跳过 ready-cache 短路——调用方（浏览器代理自愈）已经实测到
    当前 token 被拒，"10 分钟内 warmup 过" 这个乐观假设不成立，必须真跑一次
    _ensure_container 才能触发下游 alive-check 重新发布端口/token。

    force 还必须原样透传进 _ensure_container：只跳过这层 ready-cache 不够——
    _ensure_container 缓存命中快路径里还有一层 browserd 自己的 60 秒存活探测
    TTL 缓存（_ensure_browserd_alive），force 不往下传的话，60 秒内的自愈请求
    会在那一层被短路，端口/token republish 根本不会执行（Codex review 指出的
    真实问题，见 _docker_browserd.py::_ensure_browserd_alive 的 force 说明）。
    """
    calls = 0
    force_values: list[bool] = []

    class _Provider:
        def __init__(self, *_args, **_kwargs) -> None:
            pass

        async def _ensure_container(self, sandbox_type: str, *, force: bool = False) -> None:
            nonlocal calls
            del sandbox_type
            calls += 1
            force_values.append(force)

        async def disconnect(self) -> None:
            pass

    _patch_provider(monkeypatch, _Provider)
    engine = _WarmupEngine(tmp_path)

    await engine.warmup_user_sandbox("u1", source="connect")
    assert calls == 1

    await engine.warmup_user_sandbox("u1", source="chat:send")
    assert calls == 1

    await engine.warmup_user_sandbox("u1", source="browser:self-heal", force=True)
    assert calls == 2
    assert force_values == [False, True]


@pytest.mark.asyncio
async def test_warmup_failed_force_invalidates_stale_ready_cache(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """复现 Codex review 抓到的真实问题：force=True 只在这次调用本身跳过了
    ready-cache 短路，但如果这次强制 warmup 最终失败，旧的 ready_until[key]
    （之前一次成功的普通 warmup 留下的、还没到期的缓存）会原样保留——之后
    其它非 force 的普通调用方（socket connect、chat 发送各自的 warmup）会在
    这段剩余时间里一直命中这条已经被证明过时的缓存直接返回、不重新触发
    探活，即使强制 warmup 已经证明了现在的状态是坏的。force 触发时必须
    立刻清掉旧缓存条目，让其它调用方能正常重试。"""
    calls = 0

    class _Provider:
        def __init__(self, *_args, **_kwargs) -> None:
            pass

        async def _ensure_container(self, sandbox_type: str, *, force: bool = False) -> None:
            nonlocal calls
            del sandbox_type
            calls += 1
            if force:
                raise RuntimeError("BSS unavailable")

        async def disconnect(self) -> None:
            pass

    _patch_provider(monkeypatch, _Provider)
    engine = _WarmupEngine(tmp_path)

    await engine.warmup_user_sandbox("u1", source="connect")
    assert calls == 1

    with pytest.raises(RuntimeError, match="BSS unavailable"):
        await engine.warmup_user_sandbox("u1", source="browser:self-heal", force=True)
    assert calls == 2

    await engine.warmup_user_sandbox("u1", source="chat:send")
    assert calls == 3


@pytest.mark.asyncio
async def test_warmup_limits_concurrent_bss_sandbox_initialization(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    active = 0
    max_active = 0
    all_started = asyncio.Event()
    release = asyncio.Event()

    class _Provider:
        def __init__(self, *_args, **_kwargs) -> None:
            pass

        async def _ensure_container(self, sandbox_type: str, *, force: bool = False) -> None:
            del force
            nonlocal active, max_active
            del sandbox_type
            active += 1
            max_active = max(max_active, active)
            if active == 2:
                all_started.set()
            await release.wait()
            active -= 1

        async def disconnect(self) -> None:
            pass

    _patch_provider(monkeypatch, _Provider)
    monkeypatch.setattr(runtime_module, "_SANDBOX_WARMUP_CONCURRENCY", 2)
    engine = _WarmupEngine(tmp_path)

    tasks = [
        asyncio.create_task(engine.warmup_user_sandbox(f"u{index}"))
        for index in range(5)
    ]
    await all_started.wait()
    await asyncio.sleep(0)

    assert max_active == 2
    release.set()
    await asyncio.gather(*tasks)


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["warmup", "commands"])
async def test_slow_provider_factory_runs_outside_event_loop(tmp_path, monkeypatch, operation):
    import threading

    loop_thread = threading.get_ident()
    started = threading.Event()
    release = threading.Event()
    visits = []

    class Provider:
        async def _ensure_container(self, *args, **kwargs):
            return "sandbox-a"

        async def disconnect(self):
            pass

    def build(self, *args, **kwargs):
        visits.append(threading.get_ident())
        started.set()
        assert release.wait(2), "event loop could not release the slow placement query"
        return Provider()

    engine = _WarmupEngine(tmp_path)

    async def home(_user):
        return tmp_path

    monkeypatch.setattr(engine, "ensure_user_home_async", home)
    monkeypatch.setattr(_WarmupEngine, "_build_user_sandbox_provider", build)

    async def invoke():
        if operation == "warmup":
            await engine.warmup_user_sandbox("u1")
        else:
            async with engine.user_sandbox_commands("u1"):
                pass

    task = asyncio.create_task(invoke())
    try:
        assert await asyncio.to_thread(started.wait, 1)
        # This runs on the event loop while the synchronous placement query is blocked.
        release.set()
        await asyncio.wait_for(task, 2)
        assert visits and all(thread != loop_thread for thread in visits)
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)
