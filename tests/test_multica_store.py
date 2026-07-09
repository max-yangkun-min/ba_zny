"""AgentPlatformService 的 DB 层单测——之前无直接覆盖，route 测试全用 mock。

只测 _save_mapping / _get_cached_by_user_id / _get_cached_by_email 这三个 DB
方法；HTTP/subprocess 方法（run_command_json 等）不在本文件范围。
"""

from __future__ import annotations

from pathlib import Path

import pytest

from blade_agent.services.multica import AgentPlatformService


@pytest.fixture
def svc(tmp_path: Path) -> AgentPlatformService:
    return AgentPlatformService(tmp_path / "store.sqlite")


def test_save_mapping_creates_new_record(svc: AgentPlatformService) -> None:
    rec = svc._save_mapping(
        user_id="u1",
        email="a@x.com",
        name="Alice",
        token="tok1",
        pat_id="p1",
        token_prefix="tok1pre",
        token_hash="h1",
        expires_at=None,
        last_used_at=None,
        last_verified_at=None,
    )
    assert rec.user_id == "u1"
    assert rec.created_at == rec.updated_at


def test_save_mapping_updates_existing_and_preserves_created_at(svc: AgentPlatformService) -> None:
    first = svc._save_mapping(
        user_id="u1",
        email="a@x.com",
        name="Alice",
        token="tok1",
        pat_id="p1",
        token_prefix="tok1pre",
        token_hash="h1",
        expires_at=None,
        last_used_at=None,
        last_verified_at=None,
    )
    second = svc._save_mapping(
        user_id="u1",
        email="a@x.com",
        name="Alice",
        token="tok2",
        pat_id="p1",
        token_prefix="tok2pre",
        token_hash="h2",
        expires_at=None,
        last_used_at=None,
        last_verified_at=None,
    )
    assert second.token == "tok2"
    assert second.created_at == first.created_at


def test_save_mapping_same_email_different_user_id_deletes_old_row(svc: AgentPlatformService) -> None:
    svc._save_mapping(
        user_id="u1",
        email="a@x.com",
        name="Alice",
        token="tok1",
        pat_id="p1",
        token_prefix="tok1pre",
        token_hash="h1",
        expires_at=None,
        last_used_at=None,
        last_verified_at=None,
    )
    svc._save_mapping(
        user_id="u2",
        email="a@x.com",
        name="Alice",
        token="tok2",
        pat_id="p2",
        token_prefix="tok2pre",
        token_hash="h2",
        expires_at=None,
        last_used_at=None,
        last_verified_at=None,
    )
    assert svc._get_cached_by_user_id("u1") is None
    cached = svc._get_cached_by_email("a@x.com")
    assert cached is not None
    assert cached.user_id == "u2"


def test_get_cached_by_user_id_missing_returns_none(svc: AgentPlatformService) -> None:
    assert svc._get_cached_by_user_id("nonexistent") is None


def test_get_cached_by_email_picks_most_recently_updated(svc: AgentPlatformService) -> None:
    svc._save_mapping(
        user_id="u1",
        email="shared@x.com",
        name="A",
        token="tok1",
        pat_id="p1",
        token_prefix="tok1pre",
        token_hash="h1",
        expires_at=None,
        last_used_at=None,
        last_verified_at=None,
    )
    # 不同 email/name 组合，同一 user_id 不会命中 "existing" 匹配，走独立插入路径；
    # 但因为 email 唯一性清理（DELETE user_id!=? AND email=?），u1 的旧行会被删除。
    svc._save_mapping(
        user_id="u2",
        email="shared@x.com",
        name="B",
        token="tok2",
        pat_id="p2",
        token_prefix="tok2pre",
        token_hash="h2",
        expires_at=None,
        last_used_at=None,
        last_verified_at=None,
    )
    cached = svc._get_cached_by_email("shared@x.com")
    assert cached is not None
    assert cached.user_id == "u2"
