"""daemon builtin provisioning：指纹去重、失败降级、并发串行化。"""

from __future__ import annotations

import asyncio
import base64
from pathlib import Path
from types import SimpleNamespace

import pytest

from blade_agent.server import daemon_builtin_provision as prov


def _make_engine(tmp_path: Path, fingerprint: str = "fp-123") -> SimpleNamespace:
    mount = tmp_path / "builtin"
    (mount / "mcp2cli").mkdir(parents=True)
    (mount / "mcp2cli" / "SKILL.md").write_text("x", encoding="utf-8")
    return SimpleNamespace(
        builtin_skills_mount_root=mount,
        builtin_skills_fingerprint=lambda: fingerprint,
        daemon_excluded_builtin_skills=frozenset({"sandbox-browser", "diagram-design"}),
    )


def _patch(
    monkeypatch: pytest.MonkeyPatch,
    *,
    engine: SimpleNamespace,
    blade_home: str | None = "/home/a/.blade",
    daemon_request,
    sync_directory=None,
) -> list[str]:
    """接管 provisioning 的外部依赖，返回记录 _sync_directory 调用的列表。"""
    synced: list[str] = []
    connection = (
        SimpleNamespace(blade_home=blade_home) if blade_home is not None else None
    )
    registry = SimpleNamespace(get=lambda _did: connection)
    monkeypatch.setattr(prov, "get_daemon_registry", lambda: registry)
    monkeypatch.setattr(prov, "get_engine", lambda: engine)
    monkeypatch.setattr(prov, "daemon_request", daemon_request)

    async def _default_sync(_runtime, source, target, **_kw):
        synced.append(target)

    monkeypatch.setattr(prov, "_sync_directory", sync_directory or _default_sync)
    prov._locks.clear()
    return synced


@pytest.mark.asyncio
async def test_skip_when_fingerprint_matches(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = _make_engine(tmp_path, "fp-match")
    calls: list[str] = []

    async def daemon_request(_runtime, method, params, **_kw):
        calls.append(method)
        if method == "path_info":
            return {"exists": True}
        if method == "read_file":
            return {
                "content_base64": base64.b64encode(b"fp-match").decode("ascii")
            }
        return {"ok": True}

    synced = _patch(monkeypatch, engine=engine, daemon_request=daemon_request)
    await prov.provision_builtin_skills("dmi_1")

    assert synced == []  # 指纹命中不推送
    assert "write_file" not in calls


@pytest.mark.asyncio
async def test_provision_when_fingerprint_missing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = _make_engine(tmp_path, "fp-new")
    writes: list[dict] = []

    async def daemon_request(_runtime, method, params, **_kw):
        if method == "path_info":
            return {"exists": False}
        if method == "write_file":
            writes.append(params)
        return {"ok": True}

    synced = _patch(monkeypatch, engine=engine, daemon_request=daemon_request)
    await prov.provision_builtin_skills("dmi_1")

    # 触发全量推送到 <blade_home>/.agents/skills
    assert synced == ["/home/a/.blade/.agents/skills"]
    # 写入新指纹标记
    assert len(writes) == 1
    marker = writes[0]
    assert marker["path"] == "/home/a/.blade/.agents/skills/.provisioned"
    assert base64.b64decode(marker["content_base64"]).decode() == "fp-new"


@pytest.mark.asyncio
async def test_provision_excludes_sandbox_only_skills(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """只在沙盒可用的技能（如 diagram-design）不得推给 daemon：既浪费传输，
    也是 daemon 会话根本用不了、已被提示词过滤掉的 bundle。"""
    engine = _make_engine(tmp_path, "fp-new")

    async def daemon_request(_runtime, method, params, **_kw):
        return {"exists": False} if method == "path_info" else {"ok": True}

    seen: list[object] = []

    async def capture_sync(_runtime, source, target, **kwargs):
        seen.append(kwargs.get("excluded_top_levels"))

    _patch(
        monkeypatch,
        engine=engine,
        daemon_request=daemon_request,
        sync_directory=capture_sync,
    )
    await prov.provision_builtin_skills("dmi_1")

    assert seen == [frozenset({"sandbox-browser", "diagram-design"})]


@pytest.mark.asyncio
async def test_provision_when_fingerprint_differs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = _make_engine(tmp_path, "fp-new")

    async def daemon_request(_runtime, method, params, **_kw):
        if method == "path_info":
            return {"exists": True}
        if method == "read_file":
            return {"content_base64": base64.b64encode(b"fp-old").decode("ascii")}
        return {"ok": True}

    synced = _patch(monkeypatch, engine=engine, daemon_request=daemon_request)
    await prov.provision_builtin_skills("dmi_1")
    assert synced == ["/home/a/.blade/.agents/skills"]


@pytest.mark.asyncio
async def test_no_blade_home_skips(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = _make_engine(tmp_path)

    async def daemon_request(_runtime, method, params, **_kw):
        raise AssertionError("should not RPC when blade_home missing")

    synced = _patch(
        monkeypatch, engine=engine, blade_home="", daemon_request=daemon_request
    )
    await prov.provision_builtin_skills("dmi_1")
    assert synced == []


@pytest.mark.asyncio
async def test_rpc_failure_does_not_raise(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = _make_engine(tmp_path)

    async def daemon_request(_runtime, method, params, **_kw):
        raise RuntimeError("daemon offline")

    _patch(monkeypatch, engine=engine, daemon_request=daemon_request)
    # 不冒泡，静默告警
    await prov.provision_builtin_skills("dmi_1")


@pytest.mark.asyncio
async def test_concurrent_provision_serialized(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = _make_engine(tmp_path, "fp-new")

    async def daemon_request(_runtime, method, params, **_kw):
        if method == "path_info":
            return {"exists": False}
        return {"ok": True}

    active = 0
    max_active = 0

    async def slow_sync(_runtime, source, target, **_kw):
        nonlocal active, max_active
        active += 1
        max_active = max(max_active, active)
        await asyncio.sleep(0.01)
        active -= 1

    _patch(
        monkeypatch,
        engine=engine,
        daemon_request=daemon_request,
        sync_directory=slow_sync,
    )
    await asyncio.gather(
        prov.provision_builtin_skills("dmi_1"),
        prov.provision_builtin_skills("dmi_1"),
    )
    # 同一 daemon 的 provisioning 不并发
    assert max_active == 1
