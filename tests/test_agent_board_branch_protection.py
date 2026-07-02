from __future__ import annotations

from typing import Any

import pytest
from fastapi import HTTPException

from blade_agent.server.routes import agent_board_changes
from blade_agent.server.routes.agent_board_changes import (
    _branch_protection_allows_only_pr,
)


_PROTECTED = {
    "enable_push": False,
    "enable_force_push": False,
    "push_whitelist_usernames": [],
    "push_whitelist_teams": [],
    "push_whitelist_deploy_keys": False,
    "force_push_whitelist_usernames": [],
    "force_push_whitelist_teams": [],
    "force_push_whitelist_deploy_keys": False,
}


def test_branch_protection_accepts_gitea_122_missing_force_push_flag() -> None:
    assert _branch_protection_allows_only_pr(
        {
            "branch_name": "main",
            "rule_name": "main",
            "enable_push": False,
            "enable_push_whitelist": False,
            "push_whitelist_usernames": [],
            "push_whitelist_teams": [],
            "push_whitelist_deploy_keys": False,
        }
    )


def test_branch_protection_rejects_enabled_force_push() -> None:
    assert not _branch_protection_allows_only_pr(
        {
            "branch_name": "main",
            "rule_name": "main",
            "enable_push": False,
            "enable_force_push": True,
            "push_whitelist_usernames": [],
            "push_whitelist_teams": [],
            "push_whitelist_deploy_keys": False,
        }
    )


@pytest.mark.asyncio
async def test_ensure_main_branch_protection_refetches_after_empty_patch_response(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[str] = []

    async def fake_get(
        _base_url: str,
        _token: str,
        _path: str,
        **_kwargs: Any,
    ) -> dict[str, Any]:
        calls.append("get")
        if len(calls) == 1:
            return {"enable_push": True, "enable_force_push": True}
        return _PROTECTED

    async def fake_patch(
        _base_url: str,
        _token: str,
        _path: str,
        _payload: dict | None = None,
    ) -> dict[str, Any]:
        calls.append("patch")
        return {"ok": True}

    monkeypatch.setattr(agent_board_changes, "_gitea_get", fake_get)
    monkeypatch.setattr(agent_board_changes, "_gitea_patch", fake_patch)

    protection = await agent_board_changes._ensure_main_branch_protection(
        "http://gitea", "token", "owner", "repo", "main"
    )

    assert protection == _PROTECTED
    assert calls == ["get", "patch", "get"]


@pytest.mark.asyncio
async def test_ensure_main_branch_protection_refetches_after_empty_create_response(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[str] = []

    async def fake_get(
        _base_url: str,
        _token: str,
        _path: str,
        **_kwargs: Any,
    ) -> dict[str, Any]:
        calls.append("get")
        if len(calls) == 1:
            raise HTTPException(404, "not found")
        return _PROTECTED

    async def fake_post(
        _base_url: str,
        _token: str,
        _path: str,
        _payload: dict | None = None,
    ) -> dict[str, Any]:
        calls.append("post")
        return {"ok": True}

    monkeypatch.setattr(agent_board_changes, "_gitea_get", fake_get)
    monkeypatch.setattr(agent_board_changes, "_gitea_post", fake_post)

    protection = await agent_board_changes._ensure_main_branch_protection(
        "http://gitea", "token", "owner", "repo", "main"
    )

    assert protection == _PROTECTED
    assert calls == ["get", "post", "get"]
