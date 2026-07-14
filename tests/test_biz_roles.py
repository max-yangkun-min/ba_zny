from __future__ import annotations
import sqlite3
import zipfile
from pathlib import Path
from types import SimpleNamespace

import pytest

from blade_agent.host._engine_replay import EngineReplayMixin
from blade_agent.host.sessions import TemplateId
from blade_agent.server.auth import UserDB, is_platform_admin_claims
from blade_agent.server.routes._session_import_export import import_session_zip


@pytest.fixture
def user_db() -> UserDB:
    conn = sqlite3.connect(":memory:", check_same_thread=False)
    return UserDB(Path("/tmp/test-biz-roles.db"), conn=conn)


def test_first_user_becomes_bootstrap_admin(user_db: UserDB) -> None:
    assert user_db.ensure_admin_from_env_or_bootstrap("u1")
    assert user_db.is_admin("u1")
    assert user_db.list_admins()[0]["source"] == "bootstrap"

    assert not user_db.ensure_admin_from_env_or_bootstrap("u2")
    assert not user_db.is_admin("u2")


def test_env_admin_wins_without_bootstrap(user_db: UserDB) -> None:
    assert user_db.ensure_admin_from_env_or_bootstrap(
        "u2",
        email="admin@example.com",
        admin_user_ids=set(),
        admin_emails={"admin@example.com"},
    )
    assert user_db.is_admin("u2")
    assert user_db.list_admins()[0]["source"] == "env"


@pytest.mark.parametrize(
    "claims",
    [
        {"is_admin": True},
        {"role": "admin"},
        {"role": "superadmin"},
        {"is_admin": False, "roles": ["member", "superadmin"]},
        {"roles": [{"name": "admin"}]},
    ],
)
def test_platform_admin_claims_are_compatible(claims: dict[str, object]) -> None:
    assert is_platform_admin_claims(claims)


@pytest.mark.parametrize(
    "claims",
    [
        {},
        {"is_admin": False},
        {"is_admin": "true"},
        {"role": "member"},
        {"roles": ["member"]},
    ],
)
def test_regular_platform_claims_do_not_elevate(claims: dict[str, object]) -> None:
    assert not is_platform_admin_claims(claims)


def test_platform_admin_is_union_with_bootstrap(user_db: UserDB) -> None:
    assert user_db.ensure_admin_from_env_or_bootstrap("first-regular")
    assert user_db.ensure_admin_from_env_or_bootstrap("bo-admin", platform_admin=True)
    assert user_db.is_admin("first-regular")
    assert user_db.is_admin("bo-admin")
    assert {row["source"] for row in user_db.list_admins()} == {"bootstrap", "oauth"}


def test_cannot_revoke_last_admin(user_db: UserDB) -> None:
    user_db.grant_admin("u1")

    with pytest.raises(ValueError):
        user_db.revoke_admin("u1")

    user_db.grant_admin("u2")
    user_db.revoke_admin("u1")
    assert not user_db.is_admin("u1")
    assert user_db.is_admin("u2")


def test_biz_role_whitelist_none_means_default_all(user_db: UserDB) -> None:
    assert user_db.get_biz_role_whitelist("u1", "product-dev") is None

    user_db.set_biz_role_whitelist("u1", "product-dev", ["frontend", "uiue", "frontend"])
    assert user_db.get_biz_role_whitelist("u1", "product-dev") == ["frontend", "uiue"]

    user_db.set_biz_role_whitelist("u1", "product-dev", [])
    assert user_db.get_biz_role_whitelist("u1", "product-dev") is None


def test_replay_session_preserves_source_biz_role() -> None:
    class _HistoryStore:
        def all_entries(self):
            return []

        def entries(self):
            return []

    class _SessionManager:
        def __init__(self) -> None:
            self.replay_updates: list[tuple[str, dict[str, object]]] = []

        def history_store(self, session_id: str):
            return _HistoryStore()

        def update_replay_state(self, session_id: str, replay_state: dict[str, object]) -> None:
            self.replay_updates.append((session_id, replay_state))

    class _Engine(EngineReplayMixin):
        def __init__(self) -> None:
            self._session_manager = _SessionManager()
            self.create_kwargs: dict[str, object] | None = None
            self.source = SimpleNamespace(
                intent="原会话",
                solution_id="product-dev",
                biz_role_id="frontend",
                template_id=None,
                primary_skill_id=None,
            )

        def get_session(self, session_id: str):
            return self.source if session_id == "source-1" else None

        def create_session(self, intent: str, **kwargs):
            self.create_kwargs = {"intent": intent, **kwargs}
            return "replay-1"

    engine = _Engine()

    assert engine.create_replay_session("source-1", user_id="user-1") == "replay-1"
    assert engine.create_kwargs is not None
    assert engine.create_kwargs["solution_id"] == "product-dev"
    assert engine.create_kwargs["biz_role_id"] == "frontend"


def test_import_session_archive_preserves_biz_role_for_same_solution(tmp_path: Path) -> None:
    archive_path = tmp_path / "session.zip"
    with zipfile.ZipFile(archive_path, "w") as zf:
        zf.writestr(
            "session/session_metadata.json",
            (
                '{"intent":"原会话","solution_id":"product-dev",'
                '"biz_role_id":"frontend","template_id":"default"}'
            ),
        )

    class _Engine:
        def __init__(self) -> None:
            self.create_kwargs: dict[str, object] | None = None

        def create_session(self, intent: str, **kwargs):
            self.create_kwargs = {"intent": intent, **kwargs}
            return "imported-1"

        def get_session_sandbox(self, session_id: str) -> Path:
            return tmp_path / "workspace" / session_id / "workspace"

    engine = _Engine()

    result = import_session_zip(engine, archive_path, user_id="user-1")

    assert result["session_id"] == "imported-1"
    assert engine.create_kwargs is not None
    assert engine.create_kwargs["solution_id"] == "product-dev"
    assert engine.create_kwargs["biz_role_id"] == "frontend"
    assert engine.create_kwargs["template_id"] == TemplateId.DEFAULT
