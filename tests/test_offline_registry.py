from __future__ import annotations

from pathlib import Path

import httpx

from blade_agent.host.skills.info import _fetch_resource_detail
from blade_agent.host.skills.registry import SkillRegistry


def _fail_httpx_send(*args, **kwargs):
    raise AssertionError("httpx.Client.send should not be called in offline mode")


async def _fail_async_httpx_send(*args, **kwargs):
    raise AssertionError("httpx.AsyncClient.send should not be called in offline mode")


def test_skill_registry_offline_mode_skips_all_http_calls(tmp_path: Path, monkeypatch) -> None:
    builtin_dir = tmp_path / "builtin"
    builtin_dir.mkdir(parents=True, exist_ok=True)

    monkeypatch.setenv("BLADE_SERVICE_HUB_URL", "")
    monkeypatch.setattr(httpx.Client, "send", _fail_httpx_send)
    monkeypatch.setattr(httpx.AsyncClient, "send", _fail_async_httpx_send)

    registry = SkillRegistry(builtin_dir)

    assert registry.search("远程技能", registry_token="token") == []
    assert registry.fetch_remote_content("remote/skill") is None
    assert registry.download_skill("remote/skill", tmp_path / "downloaded") is None
    assert registry.count_installed_skills("token") == (False, 0)


def test_fetch_resource_detail_returns_none_without_http_when_registry_disabled(
    monkeypatch,
) -> None:
    monkeypatch.setenv("BLADE_SERVICE_HUB_URL", "")
    monkeypatch.setattr(httpx.Client, "send", _fail_httpx_send)
    monkeypatch.setattr(httpx.AsyncClient, "send", _fail_async_httpx_send)

    assert _fetch_resource_detail("resource-1", None) is None
    assert _fetch_resource_detail("resource-2", "") is None
