"""用户环境变量注入：存储、解析合并优先级、Bash/Skill 注入。"""

from __future__ import annotations

from pathlib import Path

import pytest

from blade_agent.host.tool_host import BashToolProvider
from blade_agent.server.auth import UserDB
from blade_agent.server.deps import RuntimeEnvStore

from _tool_providers_helpers import FakeCommandRunner, _context


def _user_db(tmp_path: Path) -> UserDB:
    return UserDB(tmp_path / "users.db")


def test_env_bucket_round_trip(tmp_path: Path) -> None:
    db = _user_db(tmp_path)
    assert db.get_env_bucket("u1", "global") == {}

    db.set_env_bucket("u1", "global", {"DB_HOST": "h", "DB_PASSWORD": "p"})
    assert db.get_env_bucket("u1", "global") == {"DB_HOST": "h", "DB_PASSWORD": "p"}

    db.set_env_bucket("u1", "notion", {"API_KEY": "notion-k"})
    assert db.list_env_buckets("u1") == {
        "global": {"DB_HOST": "h", "DB_PASSWORD": "p"},
        "notion": {"API_KEY": "notion-k"},
    }

    db.delete_env_bucket("u1", "notion")
    assert "notion" not in db.list_env_buckets("u1")


def test_env_bucket_coerces_non_string_values(tmp_path: Path) -> None:
    db = _user_db(tmp_path)
    db.set_env_bucket("u1", "global", {"PORT": 8020})  # type: ignore[dict-item]
    assert db.get_env_bucket("u1", "global") == {"PORT": "8020"}


def test_runtime_env_store(tmp_path: Path) -> None:
    store = RuntimeEnvStore()
    assert store.get("s1") == {}
    store.set("s1", {"SEAT_IP": "10.0.0.42"})
    assert store.get("s1") == {"SEAT_IP": "10.0.0.42"}
    store.clear("s1")
    assert store.get("s1") == {}


def test_env_resolver_merge_precedence(tmp_path: Path) -> None:
    """global 桶 < skill 桶 < runtime_env，后者覆盖前者。"""
    db = _user_db(tmp_path)
    db.set_env_bucket("u1", "global", {"SHARED": "global", "DB_HOST": "h"})
    db.set_env_bucket("u1", "notion", {"SHARED": "notion", "API_KEY": "k"})
    store = RuntimeEnvStore()
    store.set("s1", {"SHARED": "runtime", "SEAT_IP": "1.2.3.4"})

    class _Engine:
        def _resolve_session_user_id(self, session_id: str) -> str:
            return "u1"

    from blade_agent.server.deps import _make_env_resolver

    resolve = _make_env_resolver(db, store, _Engine())

    bash_scope = resolve("s1", None)
    assert bash_scope == {"SHARED": "runtime", "DB_HOST": "h", "SEAT_IP": "1.2.3.4"}

    skill_scope = resolve("s1", "notion")
    assert skill_scope["SHARED"] == "runtime"
    assert skill_scope["API_KEY"] == "k"
    assert skill_scope["DB_HOST"] == "h"


def test_env_resolver_unknown_user_degrades_to_runtime_env(tmp_path: Path) -> None:
    db = _user_db(tmp_path)
    store = RuntimeEnvStore()
    store.set("s1", {"SEAT_IP": "1.2.3.4"})

    class _Engine:
        def _resolve_session_user_id(self, session_id: str) -> None:
            return None

    from blade_agent.server.deps import _make_env_resolver

    resolve = _make_env_resolver(db, store, _Engine())
    assert resolve("s1", "notion") == {"SEAT_IP": "1.2.3.4"}


@pytest.mark.asyncio
async def test_bash_provider_injects_resolved_env(tmp_path: Path) -> None:
    runner = FakeCommandRunner()
    provider = BashToolProvider(
        runner,
        env_resolver=lambda session_id, skill_id: {"DB_HOST": "h", "SEAT_IP": "ip"},
    )
    await provider.call_tool(
        "Bash",
        {"command": "echo hi", "description": "demo"},
        context=_context(tmp_path),
    )
    _, _, _, env = runner.run_calls[-1]
    assert env is not None
    assert env["DB_HOST"] == "h"
    assert env["SEAT_IP"] == "ip"


@pytest.mark.asyncio
async def test_bash_provider_llm_env_overrides_resolved(tmp_path: Path) -> None:
    runner = FakeCommandRunner()
    provider = BashToolProvider(
        runner,
        env_resolver=lambda session_id, skill_id: {"DB_HOST": "resolved"},
    )
    await provider.call_tool(
        "Bash",
        {"command": "echo hi", "description": "demo", "env": {"DB_HOST": "llm"}},
        context=_context(tmp_path),
    )
    _, _, _, env = runner.run_calls[-1]
    assert env is not None and env["DB_HOST"] == "llm"


@pytest.mark.asyncio
async def test_bash_provider_without_resolver_still_works(tmp_path: Path) -> None:
    runner = FakeCommandRunner()
    provider = BashToolProvider(runner)
    result = await provider.call_tool(
        "Bash",
        {"command": "echo hi", "description": "demo"},
        context=_context(tmp_path),
    )
    assert not result.is_error


def test_env_name_validation_rejects_invalid_names() -> None:
    from blade_agent.server.routes.user_env import _validate_env
    from fastapi import HTTPException

    _validate_env({"VALID_KEY": "ok", "_X1": "ok"})  # 合法，不抛

    with pytest.raises(HTTPException):
        _validate_env({"BAD=KEY": "v"})
    with pytest.raises(HTTPException):
        _validate_env({"1LEADING_DIGIT": "v"})
    with pytest.raises(HTTPException):
        _validate_env({"HAS SPACE": "v"})
    with pytest.raises(HTTPException):
        _validate_env({"OK": "x" * 9000})
