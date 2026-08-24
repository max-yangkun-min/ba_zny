from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace

import pytest

from blade_agent.host._engine_runtime import EngineRuntimeMixin
from blade_agent.host import _engine_runtime as runtime_module
from blade_agent.host.sandbox import SandboxResourceLimits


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
        self._session_manager = _SessionManager(root)
        self._sandbox_skills_root = None
        self._sandbox_builtin_skills_root = root / ".builtin-skills"
        self._config = SimpleNamespace(sandbox_image="test-image")
        self._sandbox_limits = SandboxResourceLimits()
        self._network_monitor = SimpleNamespace(current=None)

    def _resolve_user_home_host_path(self, session):  # noqa: ANN001
        del session
        return None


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

        async def _ensure_container(self, sandbox_type: str) -> None:
            nonlocal calls
            assert sandbox_type == "default"
            calls += 1
            started.set()
            await release.wait()

        async def disconnect(self) -> None:
            pass

    monkeypatch.setattr(runtime_module, "DockerSandboxProvider", _Provider)
    monkeypatch.setattr(runtime_module, "build_sandbox_config", lambda *_args, **_kwargs: None)
    engine = _WarmupEngine(tmp_path)
    engine.remember_git_user_name("u1", "张三")

    first = asyncio.create_task(engine.warmup_user_sandbox("u1", source="connect"))
    await started.wait()
    second = asyncio.create_task(engine.warmup_user_sandbox("u1", source="chat:send"))
    await asyncio.sleep(0)
    assert calls == 1
    release.set()
    await asyncio.gather(first, second)

    await engine.warmup_user_sandbox("u1", source="connect")
    assert calls == 1
    assert provider_kwargs["git_user_name"] == "张三"


def test_git_user_name_requires_explicit_authenticated_display_name(
    tmp_path: Path,
) -> None:
    engine = _WarmupEngine(tmp_path)

    assert engine._resolve_git_user_name("on_opaque_provider_id") is None
    engine.remember_git_user_name("u1", None)
    engine.remember_git_user_name("u1", " ")
    assert engine._resolve_git_user_name("u1") is None

    engine.remember_git_user_name("u1", " 张三 ")
    assert engine._resolve_git_user_name("u1") == "张三"
    engine.remember_git_user_name("u1", None)
    assert engine._resolve_git_user_name("u1") == "张三"


@pytest.mark.asyncio
async def test_warmup_failure_is_not_ready_cached(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = 0

    class _Provider:
        def __init__(self, *_args, **_kwargs) -> None:
            pass

        async def _ensure_container(self, sandbox_type: str) -> None:
            nonlocal calls
            del sandbox_type
            calls += 1
            raise RuntimeError("docker unavailable")

        async def disconnect(self) -> None:
            pass

    monkeypatch.setattr(runtime_module, "DockerSandboxProvider", _Provider)
    monkeypatch.setattr(runtime_module, "build_sandbox_config", lambda *_args, **_kwargs: None)
    engine = _WarmupEngine(tmp_path)

    with pytest.raises(RuntimeError, match="docker unavailable"):
        await engine.warmup_user_sandbox("u1")
    with pytest.raises(RuntimeError, match="docker unavailable"):
        await engine.warmup_user_sandbox("u1")
    assert calls == 2


@pytest.mark.asyncio
async def test_warmup_limits_concurrent_docker_initialization(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    active = 0
    max_active = 0
    all_started = asyncio.Event()
    release = asyncio.Event()

    class _Provider:
        def __init__(self, *_args, **_kwargs) -> None:
            pass

        async def _ensure_container(self, sandbox_type: str) -> None:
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

    monkeypatch.setattr(runtime_module, "DockerSandboxProvider", _Provider)
    monkeypatch.setattr(runtime_module, "build_sandbox_config", lambda *_args, **_kwargs: None)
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
