"""运行中安装技能同步到 daemon：sync_session_skills_to_daemon 回调。"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest

from blade_agent.server import deps as server_deps
from blade_agent.server.routes import _daemon_session_assets
from blade_agent.server.routes._agent_board_runtime_binding import ProjectRuntime


def _engine(
    tmp_path: Path,
    user_id: str | None = "u1",
    plugin_names: set[str] | None = None,
) -> SimpleNamespace:
    skill_root = tmp_path / "runtime" / "skills"
    engine = SimpleNamespace(
        session_manager=SimpleNamespace(
            sandbox_skill_root=lambda _sid: skill_root,
            index=SimpleNamespace(
                get=lambda _sid: SimpleNamespace(user_id=user_id)
            ),
        )
    )
    if plugin_names is not None:
        engine.resources = SimpleNamespace(
            plugin_skill_names=lambda _sid: set(plugin_names)
        )
    return engine


def _patch_runtime_index(monkeypatch: pytest.MonkeyPatch, binding) -> None:
    # 回调内 `from ..deps import get_session_runtime_index`，故打桩 deps 上的名字
    if not hasattr(binding, "runtime_state"):
        binding.runtime_state = "active"
    monkeypatch.setattr(
        server_deps,
        "get_session_runtime_index",
        lambda: SimpleNamespace(
            get=lambda _sid: binding,
            get_including_closed=lambda _sid: binding,
        ),
    )

    async def scoped(runtime, _session_id):
        return runtime

    monkeypatch.setattr(_daemon_session_assets, "scope_daemon_session", scoped)


@pytest.mark.asyncio
async def test_sandbox_session_is_noop(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    binding = SimpleNamespace(runtime_type="sandbox", daemon_id=None)
    _patch_runtime_index(monkeypatch, binding)

    async def fail_sync(*_a, **_k):
        raise AssertionError("sandbox 会话不应触发同步")

    monkeypatch.setattr(_daemon_session_assets, "_sync_directory", fail_sync)
    # 不抛异常、不同步
    await _daemon_session_assets.sync_session_skills_to_daemon(
        _engine(tmp_path), "s1"
    )


@pytest.mark.asyncio
async def test_daemon_session_syncs_to_correct_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    binding = SimpleNamespace(runtime_type="daemon", daemon_id="dmi_1")
    _patch_runtime_index(monkeypatch, binding)
    monkeypatch.setattr(
        _daemon_session_assets,
        "_daemon_runtime",
        lambda _uid, _did: ProjectRuntime(
            runtime_type="daemon", home_path="/home/a", daemon_id="dmi_1"
        ),
    )
    targets: list[str] = []

    async def fake_sync(_runtime, _source, target):
        targets.append(target)

    monkeypatch.setattr(_daemon_session_assets, "_sync_directory", fake_sync)
    await _daemon_session_assets.sync_session_skills_to_daemon(
        _engine(tmp_path), "s1"
    )
    assert targets == ["/home/a/.blade/runtime/s1/skills"]


@pytest.mark.asyncio
async def test_daemon_sync_excludes_plugin_namespace_without_marker(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    binding = SimpleNamespace(runtime_type="daemon", daemon_id="dmi_1")
    _patch_runtime_index(monkeypatch, binding)
    monkeypatch.setattr(
        _daemon_session_assets,
        "_daemon_runtime",
        lambda _uid, _did: ProjectRuntime(
            runtime_type="daemon", home_path="/home/a", daemon_id="dmi_1"
        ),
    )
    skill_root = tmp_path / "runtime" / "skills"
    plugin_skill = skill_root / "demo" / "greet" / "SKILL.md"
    plugin_skill.parent.mkdir(parents=True)
    plugin_skill.write_text("plugin", encoding="utf-8")
    # The marker is sandbox-visible and may be deleted; the host inventory is
    # still authoritative for daemon exclusion.
    seen: list[set[str]] = []

    async def fake_request(_runtime, method, _params, **_kwargs):
        assert method == "path_info"
        return {"exists": False}

    monkeypatch.setattr(_daemon_session_assets, "daemon_request", fake_request)

    async def fake_sync(_runtime, _source, _target, **kwargs):
        seen.append(set(kwargs["excluded_top_levels"]))

    monkeypatch.setattr(_daemon_session_assets, "_sync_directory", fake_sync)
    await _daemon_session_assets.sync_session_skills_to_daemon(
        _engine(tmp_path, plugin_names={"demo"}), "s1"
    )

    assert seen == [{"demo"}]


@pytest.mark.asyncio
async def test_missing_user_id_is_noop(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    binding = SimpleNamespace(runtime_type="daemon", daemon_id="dmi_1")
    _patch_runtime_index(monkeypatch, binding)

    async def fail_sync(*_a, **_k):
        raise AssertionError("无 user_id 不应同步")

    monkeypatch.setattr(_daemon_session_assets, "_sync_directory", fail_sync)
    await _daemon_session_assets.sync_session_skills_to_daemon(
        _engine(tmp_path, user_id=None), "s1"
    )


@pytest.mark.asyncio
async def test_closing_daemon_session_cannot_resume_skill_sync(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    binding = SimpleNamespace(
        runtime_type="daemon", daemon_id="dmi_1", runtime_state="closing"
    )
    _patch_runtime_index(monkeypatch, binding)

    async def fail_sync(*_a, **_k):
        raise AssertionError("closing session must not publish assets")

    monkeypatch.setattr(_daemon_session_assets, "_sync_directory", fail_sync)
    with pytest.raises(RuntimeError, match="关闭"):
        await _daemon_session_assets.sync_session_skills_to_daemon(
            _engine(tmp_path), "s1"
        )


@pytest.mark.asyncio
async def test_sync_failure_propagates(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    binding = SimpleNamespace(runtime_type="daemon", daemon_id="dmi_1")
    _patch_runtime_index(monkeypatch, binding)
    monkeypatch.setattr(
        _daemon_session_assets,
        "_daemon_runtime",
        lambda _uid, _did: ProjectRuntime(
            runtime_type="daemon", home_path="/home/a", daemon_id="dmi_1"
        ),
    )

    async def boom(*_a, **_k):
        raise RuntimeError("daemon offline")

    monkeypatch.setattr(_daemon_session_assets, "_sync_directory", boom)
    # 向上抛，由 SkillUseService 包成 SkillExecutionError
    with pytest.raises(RuntimeError, match="daemon offline"):
        await _daemon_session_assets.sync_session_skills_to_daemon(
            _engine(tmp_path), "s1"
        )
