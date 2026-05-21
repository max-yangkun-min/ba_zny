from __future__ import annotations

import sqlite3
import zipfile
from pathlib import Path
from types import SimpleNamespace

import pytest

from blade_agent.host._engine_replay import EngineReplayMixin
from blade_agent.host.sessions import TemplateId
from blade_agent.server.auth import UserDB
from blade_agent.server.routes import software_factory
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


def test_software_factory_module_role_respects_whitelist(monkeypatch) -> None:
    monkeypatch.setattr(
        software_factory,
        "get_engine",
        lambda: SimpleNamespace(
            solution_registry=SimpleNamespace(
                list_all=lambda: [
                    SimpleNamespace(
                        id="factory-from-manifest",
                        data={"software_factory": {"issue_role": "split-from-manifest"}},
                    )
                ]
            )
        ),
    )
    monkeypatch.setattr(
        software_factory,
        "get_user_db",
        lambda: SimpleNamespace(
            get_biz_role_whitelist=lambda user_id, solution_id: ["split-from-manifest"]
        ),
    )

    assert software_factory._ensure_software_factory_module_role_available("u1") == (
        "factory-from-manifest",
        "split-from-manifest",
    )


def test_software_factory_module_role_rejects_user_without_role(monkeypatch) -> None:
    monkeypatch.setattr(
        software_factory,
        "get_engine",
        lambda: SimpleNamespace(
            solution_registry=SimpleNamespace(
                list_all=lambda: [
                    SimpleNamespace(
                        id="factory-from-manifest",
                        data={"software_factory": {"issue_role": "split-from-manifest"}},
                    )
                ]
            )
        ),
    )
    monkeypatch.setattr(
        software_factory,
        "get_user_db",
        lambda: SimpleNamespace(get_biz_role_whitelist=lambda user_id, solution_id: ["other-role"]),
    )

    with pytest.raises(Exception) as exc_info:
        software_factory._ensure_software_factory_module_role_available("u1")

    assert getattr(exc_info.value, "status_code", None) == 403


def test_software_factory_issue_setup_rejects_ambiguous_solution(monkeypatch) -> None:
    monkeypatch.setattr(
        software_factory,
        "get_engine",
        lambda: SimpleNamespace(
            solution_registry=SimpleNamespace(
                list_all=lambda: [
                    SimpleNamespace(
                        id="factory-a",
                        data={"software_factory": {"issue_role": "split-a"}},
                    ),
                    SimpleNamespace(
                        id="factory-b",
                        data={"software_factory": {"issue_role": "split-b"}},
                    ),
                ]
            )
        ),
    )

    with pytest.raises(Exception) as exc_info:
        software_factory._software_factory_issue_setup()

    assert getattr(exc_info.value, "status_code", None) == 500
