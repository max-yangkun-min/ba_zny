"""用户环境变量注入：存储、解析合并优先级、Bash/Skill 注入。"""

from __future__ import annotations

import importlib
from pathlib import Path
from types import SimpleNamespace

import pytest

from blade_agent.host.tool_host import BashToolProvider
from blade_agent.host.tool_host import bash as bash_module
from blade_agent.host.sessions import SessionIndex
from blade_agent.server.auth import PLATFORM_USER_ID, UserDB
from blade_agent.server import deps as deps_module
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


def test_sync_gitea_env_bucket_backfills_bo_values(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db = _user_db(tmp_path)
    monkeypatch.setattr(deps_module, "_user_db", db)
    monkeypatch.setattr(
        deps_module,
        "get_gitea_credential",
        lambda user_id, *, blocking=False, bearer_token=None: deps_module.GiteaCredential(
            token="gitea-token",
            base_url="http://host.docker.internal:3000",
            username="alice",
        ),
    )

    cred = deps_module.sync_gitea_env_bucket("u1", blocking=True)

    assert cred is not None
    assert db.get_env_bucket("u1", "global") == {
        "GITEA_URL": "http://host.docker.internal:3000",
        "GITEA_TOKEN": "gitea-token",
    }


def test_sync_gitea_env_bucket_preserves_user_values(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db = _user_db(tmp_path)
    db.set_env_bucket(
        "u1",
        "global",
        {
            "GITEA_URL": "http://manual-gitea:3000",
            "GITEA_TOKEN": "manual-token",
            "OTHER": "keep",
        },
    )
    monkeypatch.setattr(deps_module, "_user_db", db)
    monkeypatch.setattr(
        deps_module,
        "get_gitea_credential",
        lambda user_id, *, blocking=False, bearer_token=None: deps_module.GiteaCredential(
            token="bo-token",
            base_url="http://bo-gitea:3000",
            username="alice",
        ),
    )

    deps_module.sync_gitea_env_bucket("u1", blocking=True)

    assert db.get_env_bucket("u1", "global") == {
        "GITEA_URL": "http://manual-gitea:3000",
        "GITEA_TOKEN": "manual-token",
        "OTHER": "keep",
    }


def test_sync_gitea_env_bucket_skips_bo_when_env_complete(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db = _user_db(tmp_path)
    db.set_env_bucket(
        PLATFORM_USER_ID,
        "global",
        {
            "GITEA_URL": "http://platform-gitea:3000",
            "GITEA_TOKEN": "platform-token",
        },
    )
    monkeypatch.setattr(deps_module, "_user_db", db)

    def fail_get_gitea_credential(*args: object, **kwargs: object) -> None:
        raise AssertionError("configured Gitea env should avoid BO lookup")

    monkeypatch.setattr(deps_module, "get_gitea_credential", fail_get_gitea_credential)

    cred = deps_module.sync_gitea_env_bucket("u1", blocking=True)

    assert cred == deps_module.GiteaCredential(
        token="platform-token",
        base_url="http://platform-gitea:3000",
    )
    assert db.get_env_bucket("u1", "global") == {}


def test_sync_gitea_env_bucket_passes_bearer_token(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db = _user_db(tmp_path)
    seen: dict[str, object] = {}
    monkeypatch.setattr(deps_module, "_user_db", db)

    def fake_get_gitea_credential(
        user_id: str, *, blocking: bool = False, bearer_token: str | None = None
    ) -> deps_module.GiteaCredential:
        seen["user_id"] = user_id
        seen["blocking"] = blocking
        seen["bearer_token"] = bearer_token
        return deps_module.GiteaCredential(
            token="bo-user-token",
            base_url="http://bo-gitea:3000",
            username="alice",
        )

    monkeypatch.setattr(deps_module, "get_gitea_credential", fake_get_gitea_credential)

    deps_module.sync_gitea_env_bucket("u1", blocking=True, bearer_token="bo-jwt")

    assert seen == {"user_id": "u1", "blocking": True, "bearer_token": "bo-jwt"}
    assert db.get_env_bucket("u1", "global") == {
        "GITEA_URL": "http://bo-gitea:3000",
        "GITEA_TOKEN": "bo-user-token",
    }


def test_refresh_gitea_cred_prefers_bo_user_token(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(deps_module, "_gitea_cred_cache", {})
    monkeypatch.setattr(
        deps_module,
        "_fetch_gitea_cred_from_bo_user_token",
        lambda bearer_token: deps_module.GiteaCredential(
            token=f"from-{bearer_token}",
            base_url="http://bo-user-gitea:3000",
            username="alice",
        ),
    )

    def fail_internal_fetch(sub: str) -> deps_module.GiteaCredential | None:
        raise AssertionError("internal BO endpoint should not be used when user bearer works")

    monkeypatch.setattr(deps_module, "_fetch_gitea_cred_from_bo", fail_internal_fetch)

    cred = deps_module.get_gitea_credential("u1", blocking=True, bearer_token="jwt")

    assert cred == deps_module.GiteaCredential(
        token="from-jwt",
        base_url="http://bo-user-gitea:3000",
        username="alice",
    )


def test_refresh_gitea_cred_skips_bo_user_endpoint_in_mock(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(deps_module, "_gitea_cred_cache", {})
    monkeypatch.setattr(deps_module, "_auth_uses_mock", lambda: True)
    monkeypatch.setattr(deps_module, "_user_db", None)

    def fail_user_endpoint(bearer_token: str | None) -> None:
        raise AssertionError("mock auth must not call Blade OAuth Gitea broker")

    def fail_internal_endpoint(sub: str) -> None:
        raise AssertionError("mock auth must not call internal Gitea broker")

    monkeypatch.setattr(deps_module, "_fetch_gitea_cred_from_bo_user_token", fail_user_endpoint)
    monkeypatch.setattr(deps_module, "_fetch_gitea_cred_from_bo", fail_internal_endpoint)

    assert deps_module.get_gitea_credential("u1", blocking=True, bearer_token="mock-token") is None


@pytest.mark.asyncio
async def test_agent_board_warm_gitea_cred_skips_when_env_complete(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from blade_agent.server.routes import agent_board_changes

    db = _user_db(tmp_path)
    db.set_env_bucket(
        "u1",
        "global",
        {
            "GITEA_URL": "http://user-gitea:3000",
            "GITEA_TOKEN": "user-token",
        },
    )

    def fail_get_gitea_credential(*args: object, **kwargs: object) -> None:
        raise AssertionError("configured Gitea env should avoid warm BO lookup")

    monkeypatch.setattr(deps_module, "get_gitea_credential", fail_get_gitea_credential)

    await agent_board_changes._warm_gitea_cred("u1", user_db=db, bearer_token="mock-token")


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

        def get_session(self, session_id: str) -> None:
            return None

    from blade_agent.server.deps import _make_env_resolver

    resolve = _make_env_resolver(db, store, _Engine())

    bash_scope = resolve("s1", None)
    # compose_blade_cli_env 会额外注入 BLADE_API_URL，断言用户配置部分即可
    assert bash_scope["SHARED"] == "runtime"
    assert bash_scope["DB_HOST"] == "h"
    assert bash_scope["SEAT_IP"] == "1.2.3.4"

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

        def get_session(self, session_id: str) -> None:
            return None

    from blade_agent.server.deps import _make_env_resolver

    resolve = _make_env_resolver(db, store, _Engine())
    assert resolve("s1", "notion") == {"SEAT_IP": "1.2.3.4"}


def test_env_resolver_platform_bucket_lowest_priority(tmp_path: Path) -> None:
    """平台 global 桶在最低优先级，被用户 global / skill / runtime_env 依次覆盖。"""
    db = _user_db(tmp_path)
    db.set_env_bucket(
        PLATFORM_USER_ID, "global", {"SHARED": "platform", "PLATFORM_ONLY": "yes"}
    )
    db.set_env_bucket("u1", "global", {"SHARED": "user", "USER_GLOBAL": "ug"})
    db.set_env_bucket("u1", "notion", {"SHARED": "skill", "SKILL_KEY": "sk"})
    store = RuntimeEnvStore()
    store.set("s1", {"SHARED": "runtime", "SEAT_IP": "1.2.3.4"})

    class _Engine:
        def _resolve_session_user_id(self, session_id: str) -> str:
            return "u1"

        def get_session(self, session_id: str) -> None:
            return None

    from blade_agent.server.deps import _make_env_resolver

    resolve = _make_env_resolver(db, store, _Engine())

    bash_scope = resolve("s1", None)
    # runtime > user.global > platform.global
    assert bash_scope["SHARED"] == "runtime"
    assert bash_scope["PLATFORM_ONLY"] == "yes"
    assert bash_scope["USER_GLOBAL"] == "ug"
    assert bash_scope["SEAT_IP"] == "1.2.3.4"

    skill_scope = resolve("s1", "notion")
    # runtime > user.skill > user.global > platform.global
    assert skill_scope["SHARED"] == "runtime"
    assert skill_scope["PLATFORM_ONLY"] == "yes"
    assert skill_scope["USER_GLOBAL"] == "ug"
    assert skill_scope["SKILL_KEY"] == "sk"


def test_env_resolver_merges_persistent_session_env(tmp_path: Path) -> None:
    db = _user_db(tmp_path)
    db.set_env_bucket(PLATFORM_USER_ID, "global", {"SHARED": "platform"})
    db.set_env_bucket("u1", "global", {"SHARED": "user", "USER_ONLY": "u"})
    db.set_env_bucket("u1", "notion", {"SHARED": "skill", "SKILL_ONLY": "s"})
    store = RuntimeEnvStore()

    class _Engine:
        def _resolve_session_user_id(self, session_id: str) -> str:
            return "u1"

        def get_session(self, session_id: str) -> SimpleNamespace:
            return SimpleNamespace(
                session_env={
                    "SHARED": "session",
                    "SESSION_ONLY": "session",
                    "BLADE_API_URL": "session-url",
                }
            )

    from blade_agent.server.deps import _make_env_resolver

    resolve = _make_env_resolver(db, store, _Engine())
    scope = resolve("s1", "notion")
    assert scope["SHARED"] == "session"
    assert scope["USER_ONLY"] == "u"
    assert scope["SKILL_ONLY"] == "s"
    assert scope["SESSION_ONLY"] == "session"
    assert scope["BLADE_API_URL"] != "session-url"


def test_env_resolver_runtime_env_overrides_session_env(tmp_path: Path) -> None:
    db = _user_db(tmp_path)
    store = RuntimeEnvStore()
    store.set("s1", {"SHARED": "runtime", "RUNTIME_ONLY": "r"})

    class _Engine:
        def _resolve_session_user_id(self, session_id: str) -> str:
            return "u1"

        def get_session(self, session_id: str) -> SimpleNamespace:
            return SimpleNamespace(session_env={"SHARED": "session", "SESSION_ONLY": "s"})

    from blade_agent.server.deps import _make_env_resolver

    resolve = _make_env_resolver(db, store, _Engine())
    scope = resolve("s1", None)
    assert scope["SHARED"] == "runtime"
    assert scope["SESSION_ONLY"] == "s"
    assert scope["RUNTIME_ONLY"] == "r"


def test_env_resolver_platform_bucket_applies_to_unknown_user(tmp_path: Path) -> None:
    """会话无 user_id（如未登录场景）时，平台桶仍生效。"""
    db = _user_db(tmp_path)
    db.set_env_bucket(PLATFORM_USER_ID, "global", {"PLATFORM_KEY": "pv"})
    store = RuntimeEnvStore()

    class _Engine:
        def _resolve_session_user_id(self, session_id: str) -> None:
            return None

        def get_session(self, session_id: str) -> None:
            return None

    from blade_agent.server.deps import _make_env_resolver

    resolve = _make_env_resolver(db, store, _Engine())
    assert resolve("s1", None) == {"PLATFORM_KEY": "pv"}


def test_session_env_persists_in_session_index(tmp_path: Path) -> None:
    index = SessionIndex(tmp_path)
    index.create("s1", "demo", user_id="u1", session_env={"A": "1"})

    reopened = SessionIndex(tmp_path)
    session = reopened.get("s1")
    assert session is not None
    assert session.session_env == {"A": "1"}


def test_session_env_update_replaces_whole_value(tmp_path: Path) -> None:
    index = SessionIndex(tmp_path)
    index.create("s1", "demo", user_id="u1", session_env={"A": "1", "B": "2"})

    updated = index.update_session_env("s1", {"B": "new"})
    assert updated is not None
    assert updated.session_env == {"B": "new"}
    assert index.get("s1").session_env == {"B": "new"}  # type: ignore[union-attr]


def test_update_session_env_route_replaces_env(monkeypatch: pytest.MonkeyPatch) -> None:
    from blade_agent.server.routes import sessions

    class _Engine:
        def __init__(self) -> None:
            self.session = SimpleNamespace(id="s1", user_id="u1", session_env={"A": "1"})

        def set_session_env(self, session_id: str, session_env: dict[str, str]) -> SimpleNamespace:
            self.session = SimpleNamespace(
                id=session_id,
                intent="demo",
                status=SimpleNamespace(value="created"),
                created_at="now",
                updated_at="now",
                plan_summary=None,
                user_id="u1",
                template_id=None,
                shared=False,
                session_env=session_env,
            )
            return self.session

    engine = _Engine()
    monkeypatch.setattr(sessions, "get_engine", lambda: engine)
    monkeypatch.setattr(sessions, "_get_owned_session", lambda _engine, _sid, _uid: engine.session)

    result = sessions.update_session_env(
        "s1",
        sessions.UpdateSessionEnvRequest(env={"B": "2"}),
        user_id="u1",
    )
    assert result["env"] == {"B": "2"}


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


@pytest.mark.asyncio
async def test_bash_provider_rejects_mkdir_path_with_space(tmp_path: Path) -> None:
    runner = FakeCommandRunner()
    provider = BashToolProvider(runner)

    result = await provider.call_tool(
        "Bash",
        {"command": 'mkdir -p "bad name"', "description": "创建目录"},
        context=_context(tmp_path),
    )

    assert result.is_error
    assert "该平台禁止文件目录包含空格。" in result.output
    assert runner.run_calls == []


@pytest.mark.asyncio
async def test_bgbash_provider_rejects_mkdir_path_with_space(tmp_path: Path) -> None:
    runner = FakeCommandRunner()
    provider = BashToolProvider(runner)

    result = await provider.call_tool(
        "BgBash",
        {"command": "mkdir bad\\ name", "description": "创建目录"},
        context=_context(tmp_path),
    )

    assert result.is_error
    assert "该平台禁止文件目录包含空格。" in result.output
    assert runner.bg_calls == []


@pytest.mark.asyncio
async def test_bash_provider_allows_mkdir_space_when_env_switch_is_off(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("BLADE_ENFORCE_NO_SPACE_PATHS", "0")
    importlib.reload(bash_module)
    try:
        runner = FakeCommandRunner()
        provider = bash_module.BashToolProvider(runner)

        result = await provider.call_tool(
            "Bash",
            {"command": 'mkdir "bad name"', "description": "创建目录"},
            context=_context(tmp_path),
        )

        assert not result.is_error
        assert runner.run_calls[0][0] == 'mkdir "bad name"'
    finally:
        monkeypatch.delenv("BLADE_ENFORCE_NO_SPACE_PATHS", raising=False)
        importlib.reload(bash_module)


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
