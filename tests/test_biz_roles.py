from __future__ import annotations
import sqlite3
import json
import zipfile
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from blade_agent.host._engine_replay import EngineReplayMixin
from blade_agent.host.sessions.manager import SessionManager
from blade_agent.host.solutions import (
    BuiltinSolutionRef,
    CorruptedSessionError,
    CreateFromSessionSnapshot,
    HubSolutionRef,
    SessionSolutionIdentity,
)
from blade_auth_client.users.provisioner import CasdoorClaims

from blade_agent.server.auth import (
    AuthenticatedUser,
    UserDB,
    claims_to_dict,
    is_platform_admin_claims,
    platform_admin_claim,
    resolve_admin,
)
from blade_agent.server.routes._session_import_export import import_session_zip


@pytest.fixture
def user_db() -> UserDB:
    conn = sqlite3.connect(":memory:", check_same_thread=False)
    return UserDB(Path("/tmp/test-biz-roles.db"), conn=conn)


@pytest.mark.parametrize(
    "manifest",
    [
        "id : product-dev\nname: Demo\n",
        "'id': product-dev\nname: Demo\n",
        "{id: product-dev, name: Demo}\n",
    ],
)
def test_legacy_solution_manifest_upgrade_handles_yaml_formatting(
    tmp_path: Path,
    manifest: str,
) -> None:
    manifest_path = tmp_path / "solution.yaml"
    manifest_path.write_text(manifest, encoding="utf-8")

    SessionManager.upgrade_legacy_solution_snapshot_manifest(
        tmp_path,
        HubSolutionRef(org="org-a", name="product-dev"),
        "session-1",
    )

    assert SessionManager._snapshot_manifest_id(tmp_path) == "org-a/product-dev"
    assert "name: Demo" in manifest_path.read_text(encoding="utf-8")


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


def test_platform_admin_accepts_legacy_camel_case_claim() -> None:
    """已有中心会话可能仍携带 blade-oauth 的旧 camelCase 字段。"""
    for claims in (
        {"isAdmin": True},
        SimpleNamespace(isAdmin=True),
        SimpleNamespace(model_extra={"isAdmin": True}),
    ):
        assert is_platform_admin_claims(claims)
        assert platform_admin_claim(claims) is True


def test_claims_to_dict_preserves_provider_mapping_shape() -> None:
    """PAT/session payloads may be mappings rather than CasdoorClaims objects."""
    claims = claims_to_dict(
        {"sub": "u1", "role": "superadmin", "isAdmin": True, "permissions": ["*"]}
    )
    assert claims["sub"] == "u1"
    assert claims["role"] == "superadmin"
    assert claims["is_admin"] is True
    assert claims["permissions"] == ["*"]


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


@pytest.mark.parametrize(
    ("claims", "expected"),
    [
        ({"is_admin": True}, True),
        ({"role": "superadmin"}, True),
        ({"is_admin": False}, False),
        ({"role": "user"}, False),
        ({"roles": ["member"]}, False),
        ({}, None),
        ({"sub": "u1", "email": "u1@example.com"}, None),
    ],
)
def test_platform_admin_claim_is_tri_state(claims: dict[str, object], expected: bool | None) -> None:
    assert platform_admin_claim(claims) is expected


@pytest.mark.parametrize(
    ("is_admin", "expected"),
    [(True, True), (False, False), (None, None)],
)
def test_platform_admin_claim_on_real_sdk_claims(is_admin: bool | None, expected: bool | None) -> None:
    """必须按生产的 claims 形态验证：SDK 的 roles 缺省是 ``[]``，不是没表态的反证。"""
    claims = CasdoorClaims(sub="u1", is_admin=is_admin)
    assert claims.roles == []
    assert platform_admin_claim(claims) is expected
    # auth_setup 会把 CasdoorClaims 摊成 dict 再传下来，两种形态结论必须一致
    assert (
        platform_admin_claim(
            {"sub": claims.sub, "role": None, "roles": claims.roles, "is_admin": claims.is_admin}
        )
        is expected
    )


def test_api_key_request_cannot_bootstrap(user_db: UserDB) -> None:
    """没有 BO 表态的 API Key（legacy 本地 key）不能在空表时把自己写成管理员。"""
    auth = AuthenticatedUser(
        user_id="u1", username="u1", avatar_url=None, claims={"sub": "u1"}, via_api_key=True
    )
    assert not resolve_admin(user_db, auth)
    assert user_db.list_admins() == []

    # 已经是管理员的人用 API Key 访问，照样读得到
    user_db.grant_admin("u1")
    assert resolve_admin(user_db, auth)


def test_v3_pat_carries_bo_admin_claim(user_db: UserDB) -> None:
    """v3 PAT 是 BO 验签过的完整身份：管理员用它访问要照常判成管理员。"""
    admin = AuthenticatedUser(
        user_id="bo-admin",
        username="bo-admin",
        avatar_url=None,
        claims=claims_to_dict(CasdoorClaims(sub="bo-admin", is_admin=True)),
        via_api_key=True,
    )
    assert resolve_admin(user_db, admin)

    # 同一条链路上，BO 说不是管理员的人也要照常被撤销
    user_db.grant_admin("ex-admin", source="oauth")
    ex_admin = AuthenticatedUser(
        user_id="ex-admin",
        username="ex-admin",
        avatar_url=None,
        claims=claims_to_dict(CasdoorClaims(sub="ex-admin", is_admin=False)),
        via_api_key=True,
    )
    assert not resolve_admin(user_db, ex_admin)


def test_api_key_request_honors_env_whitelist(user_db: UserDB) -> None:
    """env 白名单是运维显式配置，API Key 入口也要认。"""
    auth = AuthenticatedUser(
        user_id="ops",
        username="ops",
        avatar_url=None,
        claims={"sub": "ops", "email": "ops@example.com"},
        via_api_key=True,
    )
    with pytest.MonkeyPatch.context() as mp:
        mp.setenv("BLADE_ADMIN_USER_IDS", "ops")
        assert resolve_admin(user_db, auth)


def test_regular_bo_user_never_bootstraps(user_db: UserDB) -> None:
    """BO 明说不是管理员时，哪怕是第一个进来的人也不能被兜底提权。"""
    assert not user_db.ensure_admin_from_env_or_bootstrap("u1", platform_admin=False)
    assert not user_db.is_admin("u1")
    assert user_db.list_admins() == []


def test_bo_downgrade_revokes_admin(user_db: UserDB) -> None:
    """BO 后台把管理员降级成普通用户后，BA 这边跟着掉权限。"""
    assert user_db.ensure_admin_from_env_or_bootstrap("u1")  # bootstrap
    assert user_db.ensure_admin_from_env_or_bootstrap("u2", platform_admin=True)  # oauth

    assert not user_db.ensure_admin_from_env_or_bootstrap("u1", platform_admin=False)
    assert not user_db.ensure_admin_from_env_or_bootstrap("u2", platform_admin=False)
    assert user_db.list_admins() == []


def test_bo_downgrade_keeps_manual_and_env_admin(user_db: UserDB) -> None:
    """手动 / env 白名单是运维显式动作，不受 BO 表态撤销。"""
    user_db.grant_admin("u1")
    assert user_db.ensure_admin_from_env_or_bootstrap("u1", platform_admin=False)

    # 先由 BO 授予、后被运维手动确认的，来源要升级成 manual，否则 BO 降级会连它一起删
    assert user_db.ensure_admin_from_env_or_bootstrap("u3", platform_admin=True)
    user_db.grant_admin("u3")
    assert user_db.ensure_admin_from_env_or_bootstrap("u3", platform_admin=False)
    assert user_db.is_admin("u3")

    assert user_db.ensure_admin_from_env_or_bootstrap(
        "u2",
        email="admin@example.com",
        platform_admin=False,
        admin_user_ids=set(),
        admin_emails={"admin@example.com"},
    )
    assert {row["user_id"]: row["source"] for row in user_db.list_admins()}["u2"] == "env"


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

    user_db.set_biz_role_whitelist(
        "u1", "product-dev", ["frontend", "uiue", "frontend"]
    )
    assert user_db.get_biz_role_whitelist("u1", "product-dev") == ["frontend", "uiue"]

    user_db.set_biz_role_whitelist("u1", "product-dev", [])
    assert user_db.get_biz_role_whitelist("u1", "product-dev") is None


def test_replay_session_preserves_source_biz_role_and_solution_snapshot(
    tmp_path: Path,
) -> None:
    from blade_agent.host.solutions import HubSolutionRef

    class _HistoryStore:
        def all_entries(self):
            return []

        def entries(self):
            return []

    class _SessionManager:
        def __init__(self) -> None:
            self.replay_updates: list[tuple[str, dict[str, object]]] = []
            self.setup_snapshot: dict[str, object] | None = None
            # 回放源必须是已结束的会话，validate_replay_source 会查这个状态
            self.index = SimpleNamespace(
                get=lambda _sid: SimpleNamespace(status=SimpleNamespace(value="completed"))
            )

        def history_store(self, session_id: str):
            return _HistoryStore()

        def update_replay_state(
            self, session_id: str, replay_state: dict[str, object]
        ) -> None:
            self.replay_updates.append((session_id, replay_state))

        def read_session_setup_snapshot(self, session_id: str):
            return self.setup_snapshot

        def blade_meta_dir(self, session_id: str) -> Path:
            return tmp_path / session_id / ".blade"

        def sandbox_skill_root(self, session_id: str) -> Path:
            return tmp_path / session_id / ".runtime" / "skills"

    class _Engine(EngineReplayMixin):
        def __init__(self) -> None:
            self._session_manager = _SessionManager()
            self.create_kwargs: dict[str, object] | None = None
            source_ref = HubSolutionRef(org="org-a", name="product-dev")
            self.archived_solution = SimpleNamespace(
                id="org-a/product-dev",
                ref=source_ref,
            )
            self.source = SimpleNamespace(
                intent="原会话",
                solution_identity=SessionSolutionIdentity.from_source_ref(source_ref),
                biz_role_id="frontend",
                template_id=None,
                primary_skill_id=None,
            )

        def get_session(self, session_id: str):
            return self.source if session_id == "source-1" else None

        def get_session_solution(self, session_id: str):
            assert session_id == "source-1"
            return self.archived_solution

        def get_session_solution_snapshot(self, session_id: str):
            skill_snapshot = self._session_manager.sandbox_skill_root(session_id)
            if not skill_snapshot.is_dir():
                raise CorruptedSessionError("Skill 快照不完整")
            solution_snapshot = (
                self._session_manager.blade_meta_dir(session_id) / "session-solution"
            )
            if not solution_snapshot.is_dir():
                raise CorruptedSessionError("Solution 快照不完整")
            return CreateFromSessionSnapshot(
                solution=self.archived_solution,
                solution_identity=self.source.solution_identity,
                skill_snapshot_root=skill_snapshot,
            )

        def create_session(self, intent: str, **kwargs):
            self.create_kwargs = {"intent": intent, **kwargs}
            return "replay-1"

    engine = _Engine()

    with pytest.raises(CorruptedSessionError, match="Skill 快照不完整"):
        engine.create_replay_session("source-1", user_id="user-1")

    (engine._session_manager.blade_meta_dir("source-1") / "session-solution").mkdir(
        parents=True
    )
    skill_snapshot_root = engine._session_manager.sandbox_skill_root("source-1")
    skill_snapshot_root.mkdir(parents=True)
    (skill_snapshot_root / "frozen.txt").write_text("old", encoding="utf-8")

    assert engine.create_replay_session("source-1", user_id="user-1") == "replay-1"
    assert engine.create_kwargs is not None
    solution_input = engine.create_kwargs["solution_input"]
    assert isinstance(solution_input, CreateFromSessionSnapshot)
    assert solution_input.solution is engine.archived_solution
    assert solution_input.skill_snapshot_root == skill_snapshot_root
    assert engine.create_kwargs["biz_role_id"] == "frontend"


def test_replay_builtin_solution_preserves_source_skill_snapshot(
    tmp_path: Path,
) -> None:
    class _HistoryStore:
        def all_entries(self):
            return []

        def entries(self):
            return []

    class _SessionManager:
        def __init__(self) -> None:
            # 回放源必须是已结束的会话，validate_replay_source 会查这个状态
            self.index = SimpleNamespace(
                get=lambda _sid: SimpleNamespace(status=SimpleNamespace(value="completed"))
            )

        def history_store(self, session_id: str):
            return _HistoryStore()

        def update_replay_state(self, session_id: str, replay_state: dict[str, object]):
            pass

        def read_session_setup_snapshot(self, session_id: str):
            return None

        def blade_meta_dir(self, session_id: str) -> Path:
            return tmp_path / session_id / ".blade"

        def sandbox_skill_root(self, session_id: str) -> Path:
            return tmp_path / session_id / ".runtime" / "skills"

    class _Engine(EngineReplayMixin):
        def __init__(self) -> None:
            self._session_manager = _SessionManager()
            self.create_kwargs: dict[str, object] | None = None
            source_ref = BuiltinSolutionRef(name="general_chat")
            self.source_solution = SimpleNamespace(id="general_chat", ref=source_ref)
            self.source = SimpleNamespace(
                intent="原会话",
                solution_identity=SessionSolutionIdentity.from_source_ref(source_ref),
                biz_role_id="default",
                template_id=None,
                primary_skill_id=None,
            )

        def get_session(self, session_id: str):
            return self.source if session_id == "source-1" else None

        def get_session_solution(self, session_id: str):
            assert session_id == "source-1"
            return self.source_solution

        def get_session_solution_snapshot(self, session_id: str):
            skill_snapshot = self._session_manager.sandbox_skill_root(session_id)
            if not skill_snapshot.is_dir():
                raise CorruptedSessionError("Skill 快照不完整")
            return CreateFromSessionSnapshot(
                solution=self.source_solution,
                solution_identity=self.source.solution_identity,
                skill_snapshot_root=skill_snapshot,
            )

        def create_session(self, intent: str, **kwargs):
            self.create_kwargs = {"intent": intent, **kwargs}
            return "replay-1"

    engine = _Engine()

    with pytest.raises(CorruptedSessionError, match="Skill 快照不完整"):
        engine.create_replay_session("source-1", user_id="user-1")

    source_skill_snapshot = engine._session_manager.sandbox_skill_root("source-1")
    source_skill_snapshot.mkdir(parents=True)
    (source_skill_snapshot / "frozen.txt").write_text("old", encoding="utf-8")

    assert engine.create_replay_session("source-1", user_id="user-1") == "replay-1"
    assert engine.create_kwargs is not None
    solution_input = engine.create_kwargs["solution_input"]
    assert isinstance(solution_input, CreateFromSessionSnapshot)
    assert solution_input.solution is engine.source_solution
    assert solution_input.skill_snapshot_root == source_skill_snapshot


def test_import_session_archive_preserves_biz_role_for_same_solution(
    tmp_path: Path,
) -> None:
    archive_path = tmp_path / "session.zip"
    with zipfile.ZipFile(archive_path, "w") as zf:
        zf.writestr(
            "session/session_metadata.json",
            (
                '{"intent":"原会话","solution_id":"product-dev",'
                '"biz_role_id":"frontend","template_id":"default"}'
            ),
        )
        zf.writestr(
            "session/.blade/session-setup.json",
            '{"solution_id":"product-dev","solution_registry_id":"org-a/product-dev"}',
        )
        zf.writestr(
            "session/.blade/session-solution/version.txt",
            "archived-version",
        )

    class _Engine:
        def __init__(self) -> None:
            self.create_kwargs: dict[str, object] | None = None
            self.session_manager = SimpleNamespace(
                blade_meta_dir=lambda session_id: (
                    tmp_path / "workspace" / session_id / ".blade"
                )
            )

        def create_session(self, intent: str, **kwargs):
            self.create_kwargs = {"intent": intent, **kwargs}
            blade_dir = tmp_path / "workspace" / "imported-1" / ".blade"
            solution_dir = blade_dir / "session-solution"
            solution_dir.mkdir(parents=True)
            (solution_dir / "version.txt").write_text(
                "latest-version",
                encoding="utf-8",
            )
            (blade_dir / "session-setup.json").write_text(
                "latest-setup",
                encoding="utf-8",
            )
            return "imported-1"

        def get_session_sandbox(self, session_id: str) -> Path:
            return tmp_path / "workspace" / session_id / "workspace"

    engine = _Engine()

    result = import_session_zip(
        engine,
        archive_path,
        user_id="user-1",
        solution_id="org-a/product-dev",
    )

    assert result["session_id"] == "imported-1"
    assert engine.create_kwargs is not None
    assert engine.create_kwargs["solution_id"] == "org-a/product-dev"
    assert engine.create_kwargs["biz_role_id"] == "frontend"
    assert engine.create_kwargs["template_id"] is None
    imported_blade_dir = tmp_path / "workspace" / "imported-1" / ".blade"
    assert (imported_blade_dir / "session-setup.json").read_text() == "latest-setup"
    assert (
        imported_blade_dir / "session-solution" / "version.txt"
    ).read_text() == "latest-version"


def test_import_session_archive_drops_biz_role_for_other_hub_package(
    tmp_path: Path,
) -> None:
    archive_path = tmp_path / "session.zip"
    with zipfile.ZipFile(archive_path, "w") as zf:
        zf.writestr(
            "session/session_metadata.json",
            '{"intent":"原会话","solution_id":"product-dev","biz_role_id":"frontend"}',
        )
        zf.writestr(
            "session/.blade/session-setup.json",
            '{"solution_id":"product-dev","solution_registry_id":"org-a/product-dev"}',
        )

    class _Engine:
        def __init__(self) -> None:
            self.create_kwargs: dict[str, object] | None = None
            self.session_manager = SimpleNamespace(
                blade_meta_dir=lambda session_id: (
                    tmp_path / "workspace" / session_id / ".blade"
                )
            )

        def create_session(self, intent: str, **kwargs):
            self.create_kwargs = {"intent": intent, **kwargs}
            return "imported-1"

        def get_session_sandbox(self, session_id: str) -> Path:
            return tmp_path / "workspace" / session_id / "workspace"

    engine = _Engine()

    import_session_zip(
        engine,
        archive_path,
        user_id="user-1",
        solution_id="org-b/product-dev",
    )

    assert engine.create_kwargs is not None
    assert engine.create_kwargs["solution_id"] == "org-b/product-dev"
    assert engine.create_kwargs["biz_role_id"] is None


def test_import_session_archive_drops_snapshot_only_role_for_hub_override(
    tmp_path: Path,
) -> None:
    archive_path = tmp_path / "snapshot-only.zip"
    with zipfile.ZipFile(archive_path, "w") as zf:
        zf.writestr(
            "session/session_metadata.json",
            '{"solution_id":"org-a/product-dev","biz_role_id":"frontend"}',
        )
        zf.writestr(
            "session/.blade/session-setup.json",
            '{"solution_identity":{"solution_id":"org-a/product-dev",'
            '"source_ref":null}}',
        )

    class _Engine:
        def __init__(self) -> None:
            self.create_kwargs: dict[str, object] | None = None
            self.session_manager = SimpleNamespace(
                blade_meta_dir=lambda session_id: (
                    tmp_path / "workspace" / session_id / ".blade"
                )
            )

        def create_session(self, intent: str, **kwargs):
            self.create_kwargs = {"intent": intent, **kwargs}
            return "imported-1"

        def get_session_sandbox(self, session_id: str) -> Path:
            return tmp_path / "workspace" / session_id / "workspace"

    engine = _Engine()

    import_session_zip(
        engine,
        archive_path,
        user_id="user-1",
        solution_id="org-a/product-dev",
    )

    assert engine.create_kwargs is not None
    assert engine.create_kwargs["biz_role_id"] is None


def test_import_session_archive_can_use_existing_session_snapshot(
    tmp_path: Path,
) -> None:
    archive_path = tmp_path / "history.zip"
    with zipfile.ZipFile(archive_path, "w") as zf:
        zf.writestr("session/session_metadata.json", '{"intent":"导入历史"}')

    skill_snapshot = tmp_path / "source-skills"
    skill_snapshot.mkdir()
    source_solution = SimpleNamespace(id="draft", ref=None)
    source_snapshot = CreateFromSessionSnapshot(
        solution=source_solution,
        solution_identity=SessionSolutionIdentity.from_snapshot("draft"),
        skill_snapshot_root=skill_snapshot,
    )

    class _Engine:
        def __init__(self) -> None:
            self.create_kwargs: dict[str, object] | None = None
            self.session_manager = SimpleNamespace(
                blade_meta_dir=lambda session_id: (
                    tmp_path / "workspace" / session_id / ".blade"
                )
            )

        def create_session(self, intent: str, **kwargs):
            self.create_kwargs = {"intent": intent, **kwargs}
            return "imported-1"

        def get_session_sandbox(self, session_id: str) -> Path:
            return tmp_path / "workspace" / session_id / "workspace"

    engine = _Engine()
    result = import_session_zip(
        engine,
        archive_path,
        user_id="user-1",
        solution_snapshot=source_snapshot,
        solution_snapshot_biz_role_id="legal",
    )

    assert result == {"session_id": "imported-1"}
    assert engine.create_kwargs is not None
    assert engine.create_kwargs["solution_input"] is source_snapshot
    assert engine.create_kwargs["biz_role_id"] == "legal"


def test_import_session_archive_restores_builtin_skill_snapshot(
    tmp_path: Path,
) -> None:
    archive_path = tmp_path / "builtin-session.zip"
    with zipfile.ZipFile(archive_path, "w") as zf:
        zf.writestr(
            "session/session_metadata.json",
            '{"intent":"内置会话","solution_id":"general_chat"}',
        )
        zf.writestr(
            "session/.blade/session-skills/frozen/SKILL.md",
            "archived builtin skill",
        )

    builtin_ref = BuiltinSolutionRef(name="general_chat")
    builtin_solution = SimpleNamespace(id="general_chat", ref=builtin_ref)

    class _Engine:
        def __init__(self) -> None:
            self.create_kwargs: dict[str, object] | None = None
            self.solution_registry = SimpleNamespace(
                get=lambda solution_id: (
                    builtin_solution if solution_id == "general_chat" else None
                )
            )
            self.session_manager = SimpleNamespace(
                blade_meta_dir=lambda session_id: (
                    tmp_path / "workspace" / session_id / ".blade"
                )
            )

        def create_session(self, intent: str, **kwargs):
            self.create_kwargs = {"intent": intent, **kwargs}
            solution_input = kwargs["solution_input"]
            assert isinstance(solution_input, CreateFromSessionSnapshot)
            assert (
                solution_input.skill_snapshot_root / "frozen" / "SKILL.md"
            ).read_text(encoding="utf-8") == "archived builtin skill"
            return "imported-builtin"

        def get_session_sandbox(self, session_id: str) -> Path:
            return tmp_path / "workspace" / session_id / "workspace"

    engine = _Engine()

    result = import_session_zip(engine, archive_path, user_id="user-1")

    assert result == {"session_id": "imported-builtin"}
    assert engine.create_kwargs is not None
    solution_input = engine.create_kwargs["solution_input"]
    assert isinstance(solution_input, CreateFromSessionSnapshot)
    assert solution_input.solution is builtin_solution
    assert solution_input.solution_identity.source_ref == builtin_ref


def test_import_session_archive_uses_archived_hub_solution_snapshot(
    tmp_path: Path,
) -> None:
    archive_path = tmp_path / "hub-session.zip"
    with zipfile.ZipFile(archive_path, "w") as zf:
        zf.writestr(
            "session/session_metadata.json",
            '{"intent":"原会话","solution_id":"product-dev","biz_role_id":"frontend"}',
        )
        zf.writestr(
            "session/.blade/session-setup.json",
            '{"solution_id":"product-dev","solution_registry_id":"org-a/product-dev"}',
        )
        zf.writestr(
            "session/.blade/session-solution/solution.yaml",
            "id: product-dev\n",
        )
        zf.writestr(
            "session/.blade/session-solution/version.txt",
            "archived-version",
        )
        zf.writestr(
            "session/.blade/session-skills/.sources.json",
            "[]",
        )

    archived_ref = HubSolutionRef(org="org-a", name="product-dev")
    archived_solution = SimpleNamespace(id="org-a/product-dev", ref=archived_ref)

    class _Engine:
        def __init__(self) -> None:
            self.create_kwargs: dict[str, object] | None = None
            self.loaded_snapshot: tuple[str, str, str] | None = None
            self.archived_skill_content: str | None = None
            self.session_manager = SimpleNamespace(
                upgrade_legacy_solution_snapshot_manifest=(
                    SessionManager.upgrade_legacy_solution_snapshot_manifest
                ),
                blade_meta_dir=lambda session_id: (
                    tmp_path / "workspace" / session_id / ".blade"
                ),
            )

        def load_solution_snapshot(
            self,
            solution_id: str,
            snapshot_dir: Path,
            *,
            registry_id: str,
            validate_imported_skills: bool,
        ):
            assert validate_imported_skills is False
            self.loaded_snapshot = (
                solution_id,
                registry_id,
                (snapshot_dir / "version.txt").read_text(encoding="utf-8"),
            )
            return archived_solution

        def create_session(self, intent: str, **kwargs):
            self.create_kwargs = {"intent": intent, **kwargs}
            solution_input = kwargs["solution_input"]
            assert isinstance(solution_input, CreateFromSessionSnapshot)
            self.archived_skill_content = (
                solution_input.skill_snapshot_root / ".sources.json"
            ).read_text(encoding="utf-8")
            return "imported-hub"

        def get_session_sandbox(self, session_id: str) -> Path:
            return tmp_path / "workspace" / session_id / "workspace"

    engine = _Engine()

    result = import_session_zip(engine, archive_path, user_id="user-1")

    assert result == {"session_id": "imported-hub"}
    assert engine.loaded_snapshot == (
        "product-dev",
        "org-a/product-dev",
        "archived-version",
    )
    assert engine.create_kwargs is not None
    assert engine.create_kwargs["solution_id"] is None
    solution_input = engine.create_kwargs["solution_input"]
    assert isinstance(solution_input, CreateFromSessionSnapshot)
    assert solution_input.solution is archived_solution
    assert engine.archived_skill_content == "[]"
    assert engine.create_kwargs["defer_solution_init"] is True


def test_import_session_archive_uses_archived_draft_solution_snapshot(
    tmp_path: Path,
) -> None:
    archive_path = tmp_path / "draft-session.zip"
    with zipfile.ZipFile(archive_path, "w") as zf:
        zf.writestr(
            "session/session_metadata.json",
            '{"intent":"草稿测试","solution_id":null,"biz_role_id":"writer"}',
        )
        zf.writestr(
            "session/.blade/session-setup.json",
            '{"solution_ref":null,"snapshot_manifest_id":"draft-demo"}',
        )
        zf.writestr(
            "session/.blade/session-solution/solution.yaml",
            "id: draft-demo\n",
        )
        zf.writestr(
            "session/.blade/session-skills/.sources.json",
            "[]",
        )

    archived_solution = SimpleNamespace(id="draft-demo")

    class _Engine:
        def __init__(self) -> None:
            self.registry_id: str | None | object = object()
            self.create_kwargs: dict[str, object] | None = None
            self.session_manager = SimpleNamespace(
                blade_meta_dir=lambda session_id: (
                    tmp_path / "workspace" / session_id / ".blade"
                )
            )

        def load_solution_snapshot(
            self,
            solution_id: str,
            snapshot_dir: Path,
            *,
            registry_id: str | None,
            validate_imported_skills: bool,
        ):
            assert validate_imported_skills is False
            assert solution_id == "draft-demo"
            assert (snapshot_dir / "solution.yaml").is_file()
            self.registry_id = registry_id
            return archived_solution

        def create_session(self, intent: str, **kwargs):
            self.create_kwargs = {"intent": intent, **kwargs}
            return "imported-draft"

        def get_session_sandbox(self, session_id: str) -> Path:
            return tmp_path / "workspace" / session_id / "workspace"

    engine = _Engine()

    result = import_session_zip(engine, archive_path, user_id="user-1")

    assert result == {"session_id": "imported-draft"}
    assert engine.registry_id is None
    assert engine.create_kwargs is not None
    solution_input = engine.create_kwargs["solution_input"]
    assert isinstance(solution_input, CreateFromSessionSnapshot)
    assert solution_input.solution is archived_solution
    assert engine.create_kwargs["biz_role_id"] == "writer"
    assert engine.create_kwargs["defer_solution_init"] is True


def test_import_session_archive_rejects_incomplete_runtime_snapshot(
    tmp_path: Path,
) -> None:
    archive_path = tmp_path / "incomplete-session.zip"
    with zipfile.ZipFile(archive_path, "w") as zf:
        zf.writestr(
            "session/.blade/session-setup.json",
            '{"solution_ref":null,"snapshot_manifest_id":"draft-demo"}',
        )
        zf.writestr(
            "session/.blade/session-solution/solution.yaml",
            "id: draft-demo\n",
        )

    class _Engine:
        def load_solution_snapshot(self, *_args, **_kwargs):
            return SimpleNamespace(id="draft-demo")

    with pytest.raises(HTTPException, match="请从原会话重新导出"):
        import_session_zip(_Engine(), archive_path, user_id="user-1")


def test_import_session_archive_rejects_missing_solution_snapshot(
    tmp_path: Path,
) -> None:
    archive_path = tmp_path / "missing-solution.zip"
    with zipfile.ZipFile(archive_path, "w") as zf:
        zf.writestr(
            "session/session_metadata.json",
            '{"solution_id":"private-draft"}',
        )
        zf.writestr(
            "session/.blade/session-skills/.sources.json",
            "[]",
        )

    with pytest.raises(HTTPException, match="缺少 Solution 快照"):
        import_session_zip(object(), archive_path, user_id="user-1")


def test_import_session_archive_restores_skills_without_solution(
    tmp_path: Path,
) -> None:
    """没有 Solution 的普通会话，归档里的会话 Skill 也必须铺回技能根目录。"""
    archive_path = tmp_path / "general-session.zip"
    with zipfile.ZipFile(archive_path, "w") as zf:
        zf.writestr("session/workspace/.agent/scenario/config.json", '{"init_script":"touch must-not-run"}')
        zf.writestr("session/session_metadata.json", '{"intent":"普通会话"}')
        zf.writestr(
            "session/.blade/session-skills/local/ping/SKILL.md",
            "---\nname: local/ping\n---\npong\n",
        )

    skill_root = tmp_path / "runtime" / "imported-general" / "skills"
    invalidated: list[Path] = []

    class _Engine:
        def __init__(self) -> None:
            self.session_manager = SimpleNamespace(
                sandbox_skill_root=lambda session_id: skill_root,
                blade_meta_dir=lambda session_id: (
                    tmp_path / "workspace" / session_id / ".blade"
                ),
            )
            self.skill_registry = SimpleNamespace(
                invalidate_session_skills=invalidated.append
            )

        def create_session(self, intent: str, **kwargs):
            assert kwargs["solution_input"] is None
            # 建会话时会按当前环境的 skill 源铺一遍，导入必须整根替换掉它
            (skill_root / "local" / "from-this-env").mkdir(parents=True)
            (skill_root / "local" / "from-this-env" / "SKILL.md").write_text(
                "---\nname: local/from-this-env\n---\nbody\n", encoding="utf-8"
            )
            return "imported-general"

        def get_session_sandbox(self, session_id: str) -> Path:
            return tmp_path / "workspace" / session_id / "workspace"

    result = import_session_zip(_Engine(), archive_path, user_id="user-1")

    assert result == {"session_id": "imported-general"}
    restored_config = tmp_path / "workspace" / "imported-general" / "workspace" / ".agent" / "scenario" / "config.json"
    assert json.loads(restored_config.read_text())["init_script"] == "touch must-not-run"
    assert not (restored_config.parents[2] / "must-not-run").exists()
    assert (skill_root / "local" / "ping" / "SKILL.md").read_text(
        encoding="utf-8"
    ) == "---\nname: local/ping\n---\npong\n"
    # 归档里没有的技能不能残留，否则导入结果不是导出时那套运行环境
    assert not (skill_root / "local" / "from-this-env").exists()
    assert invalidated == [skill_root]


def test_import_session_archive_keeps_selected_solution_skills(
    tmp_path: Path,
) -> None:
    """显式选定 Solution 时，归档里的旧技能不能覆盖刚装好的这一套。"""
    archive_path = tmp_path / "with-solution.zip"
    with zipfile.ZipFile(archive_path, "w") as zf:
        zf.writestr("session/session_metadata.json", '{"intent":"选定方案"}')
        zf.writestr(
            "session/.blade/session-skills/local/stale/SKILL.md",
            "archived stale skill",
        )

    skill_root = tmp_path / "runtime" / "imported-selected" / "skills"
    invalidated: list[Path] = []

    class _Engine:
        def __init__(self) -> None:
            self.session_manager = SimpleNamespace(
                sandbox_skill_root=lambda session_id: skill_root,
                blade_meta_dir=lambda session_id: (
                    tmp_path / "workspace" / session_id / ".blade"
                ),
            )
            self.skill_registry = SimpleNamespace(
                invalidate_session_skills=invalidated.append
            )
            self.solution_registry = SimpleNamespace(get=lambda solution_id: None)

        def create_session(self, intent: str, **kwargs):
            assert kwargs["solution_id"] == "hub-package"
            return "imported-selected"

        def get_session_sandbox(self, session_id: str) -> Path:
            return tmp_path / "workspace" / session_id / "workspace"

    result = import_session_zip(
        _Engine(), archive_path, user_id="user-1", solution_id="hub-package"
    )

    assert result == {"session_id": "imported-selected"}
    assert not skill_root.exists()
    assert invalidated == []


def test_preview_detects_skills_from_runtime_snapshot(tmp_path: Path) -> None:
    """技能归档在 .blade/session-skills 下，导入预览也要能识别出来。"""
    from blade_agent.server.routes._session_import_export import preview_session_import

    archive_path = tmp_path / "preview.zip"
    with zipfile.ZipFile(archive_path, "w") as zf:
        zf.writestr("session/session_metadata.json", '{"intent":"预览"}')
        zf.writestr(
            "session/.blade/session-skills/local/ping/SKILL.md",
            "---\nname: local/ping\ndescription: 回复 pong\n---\npong\n",
        )
        # 老包里的位置也要继续识别
        zf.writestr(
            "session/workspace/.agents/skills/legacy/old/SKILL.md",
            "---\nname: legacy/old\ndescription: 旧位置\n---\nbody\n",
        )

    class _Upload:
        filename = "preview.zip"

        def __init__(self, path: Path) -> None:
            self.file = path.open("rb")

    result = preview_session_import(_Upload(archive_path))

    found = {item["name"]: item["path"] for item in result["skills"]}
    assert found == {"local/ping": "local/ping", "legacy/old": "legacy/old"}


def test_preview_ignores_scenario_from_new_and_legacy_export_layout(
    tmp_path: Path,
) -> None:
    """Both historical layouts decode normally; retired config is never surfaced."""
    from blade_agent.server.routes._session_import_export import preview_session_import

    archive_path = tmp_path / "preview-scenario.zip"
    with zipfile.ZipFile(archive_path, "w") as zf:
        zf.writestr(
            "session/session_metadata.json",
            '{"intent":"预览","archive_layout":"flat"}',
        )
        zf.writestr(
            "session/.agent/scenario/config.json",
            '{"goal":"新位置"}',
        )

    class _Upload:
        filename = "preview-scenario.zip"

        def __init__(self, path: Path) -> None:
            self.file = path.open("rb")

    result = preview_session_import(_Upload(archive_path))
    assert result["scenario"] is None

    legacy_archive_path = tmp_path / "preview-scenario-legacy.zip"
    with zipfile.ZipFile(legacy_archive_path, "w") as zf:
        zf.writestr("session/session_metadata.json", '{"intent":"预览"}')
        zf.writestr(
            "session/workspace/.agent/scenario/config.json",
            '{"goal":"老位置"}',
        )

    legacy_result = preview_session_import(_Upload(legacy_archive_path))
    assert legacy_result["scenario"] is None


def test_preview_ignores_legacy_scenario_path_inside_real_flat_workspace_dir(
    tmp_path: Path,
) -> None:
    """新版归档（archive_layout: "flat"）如果项目自己有个真实的 workspace/
    子目录，且里面恰好也有一份 .agent/scenario/config.json，这只是普通项目
    内容，不能被误判成会话本身的场景——新布局的场景文件只认根路径。
    """
    from blade_agent.server.routes._session_import_export import preview_session_import

    archive_path = tmp_path / "preview-flat-with-real-workspace-dir.zip"
    with zipfile.ZipFile(archive_path, "w") as zf:
        zf.writestr(
            "session/session_metadata.json",
            '{"intent":"预览","archive_layout":"flat"}',
        )
        zf.writestr(
            "session/workspace/.agent/scenario/config.json",
            '{"goal":"不相关的项目内容"}',
        )

    class _Upload:
        filename = "preview-flat-with-real-workspace-dir.zip"

        def __init__(self, path: Path) -> None:
            self.file = path.open("rb")

    result = preview_session_import(_Upload(archive_path))
    assert result["scenario"] is None


def test_preview_ignores_nested_scenario_config_not_at_workspace_root(
    tmp_path: Path,
) -> None:
    """项目自己嵌套的依赖/fixture 目录如果也带一份 .agent/scenario/config.json，
    不能被误认成会话本身的场景——只认工作区根目录（或旧版 workspace/ 根目录）
    下的那一份。
    """
    from blade_agent.server.routes._session_import_export import preview_session_import

    archive_path = tmp_path / "preview-nested-scenario.zip"
    with zipfile.ZipFile(archive_path, "w") as zf:
        zf.writestr("session/session_metadata.json", '{"intent":"预览"}')
        zf.writestr(
            "session/vendor/fixture/.agent/scenario/config.json",
            '{"goal":"不相关的嵌套场景"}',
        )

    class _Upload:
        filename = "preview-nested-scenario.zip"

        def __init__(self, path: Path) -> None:
            self.file = path.open("rb")

    result = preview_session_import(_Upload(archive_path))
    assert result["scenario"] is None
