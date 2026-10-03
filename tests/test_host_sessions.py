from __future__ import annotations

import json
import shutil
import sqlite3
import sys
import threading
from pathlib import Path
from unittest.mock import AsyncMock

import pytest

import blade_agent.host._engine_session_create as session_create_module
import blade_agent.host._engine_runtime as engine_runtime_module
from blade_agent.host import Engine, EngineConfig
from blade_agent.host.sessions import (
    SessionIndex,
    SessionManager,
    TemplateId,
)
from blade_agent.host.sessions.runtime_index import SessionRuntimeIndex
from blade_agent.host.sessions.templates import normalize_template_prefix
from blade_agent.host.solutions import (
    BuiltinSolutionRef,
    CorruptedSessionError,
    CreateFromSessionSnapshot,
    CreateWithLatestSolution,
    HubSolutionRef,
    SessionSolutionIdentity,
    SolutionLoadError,
    SolutionManifestIdFilter,
    SolutionSourceFilter,
)
from blade_agent.services.sandbox_port_pool import (
    DEFAULT_USER_BLOCK_SIZE,
    SandboxPortPool,
)
from tests._helpers import make_skill_disk_path


pytestmark = pytest.mark.usefixtures("offline_model_http")


def _write_skill_doc(
    skills_dir: Path, dir_name: str | Path, title: str, description: str
) -> None:
    skill_dir = skills_dir / dir_name
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text(
        f"---\nname: {title}\ndescription: {description}\n---\nbody\n",
        encoding="utf-8",
    )


def _make_engine(tmp_path: Path) -> Engine:
    skills_path = tmp_path / "skills"
    skills_path.mkdir()
    workspace = tmp_path / "workspace"
    return Engine(
        skill_source_paths=[skills_path],
        workspace_path=workspace,
        config=EngineConfig(
            model="test-model",
            api_key="test-key",
            base_url="http://example.com",
        ),
        download_cache_path=skills_path,
    )


def test_engine_create_session_syncs_registered_skill_sources_and_manifest(
    tmp_path: Path,
) -> None:
    source_a = tmp_path / "skills-a"
    source_b = tmp_path / "skills-b"
    source_a.mkdir()
    source_b.mkdir()
    _write_skill_doc(
        source_a,
        make_skill_disk_path("finance", "close-books"),
        "finance/close-books",
        "关账流程",
    )
    _write_skill_doc(
        source_b, make_skill_disk_path("legal", "review"), "legal/review", "法务审阅"
    )
    (source_b / "ignored").mkdir(parents=True, exist_ok=True)
    (source_b / "ignored" / "README.md").write_text("no frontmatter", encoding="utf-8")

    engine = Engine(
        skill_source_paths=[source_a, source_b],
        workspace_path=tmp_path / "workspace",
        config=EngineConfig(
            model="test-model",
            api_key="test-key",
            base_url="http://example.com",
        ),
        download_cache_path=source_a,
    )

    session_id = engine.create_session(
        "demo", user_id="user-1", template_id=TemplateId.SHIP_ATTACK
    )
    skill_root = engine.session_manager.sandbox_skill_root(session_id)

    assert (
        skill_root / make_skill_disk_path("finance", "close-books") / "SKILL.md"
    ).is_file()
    assert (skill_root / make_skill_disk_path("legal", "review") / "SKILL.md").is_file()
    assert not (skill_root / "ignored").exists()

    manifest = json.loads((skill_root / ".sources.json").read_text(encoding="utf-8"))
    assert manifest["version"] == 1
    assert manifest["synced_from_sources"] == [
        "finance/close-books",
        "legal/review",
    ]
    assert manifest["last_sync"].endswith("Z")


def test_engine_create_session_persists_enable_thinking(tmp_path: Path) -> None:
    engine = _make_engine(tmp_path)

    session_id = engine.create_session(
        "thinking preference", user_id="user-1", enable_thinking=False
    )

    header = engine.session_manager.history_store(session_id).session_header()
    config = engine.session_manager.get_session_config(session_id)
    assert header is not None
    assert header["enable_thinking"] is False
    assert config.enable_thinking is False


def test_session_index_migration_keeps_solution_rows_template_free(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    db_path = workspace / ".sessions.db"

    conn = sqlite3.connect(str(db_path))
    conn.execute(
        """
        CREATE TABLE sessions (
            id TEXT PRIMARY KEY,
            intent TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'created',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            plan_summary TEXT,
            solution_id TEXT,
            template_id TEXT
        )
        """
    )
    now = "2026-05-06T00:00:00+00:00"
    conn.execute(
        """
        INSERT INTO sessions (id, intent, status, created_at, updated_at, solution_id, template_id)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        ("solution-session", "intent", "created", now, now, "skill_editor", None),
    )
    conn.commit()
    conn.close()

    _index = SessionIndex(workspace)  # 构造的迁移副作用才是本测试的断言对象
    raw = sqlite3.connect(str(db_path))
    row = raw.execute(
        "SELECT solution_id, template_id FROM sessions WHERE id=?",
        ("solution-session",),
    ).fetchone()
    raw.close()

    assert row == ("skill_editor", None)


def test_session_index_persists_monotonic_sequence(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    index = SessionIndex(workspace)
    index.create("session-1", "intent")

    assert index.current_sequence("session-1") == 0
    assert index.next_sequence("session-1") == 1
    assert index.next_sequence("session-1") == 2
    assert index.current_sequence("session-1") == 2

    # 重启后从 DB 预留水位继续：允许跳过未用完的区间，但必须严格递增。
    reopened = SessionIndex(workspace)
    assert reopened.next_sequence("session-1") > 2


def test_set_intent_if_empty_does_not_overwrite_title(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    index = SessionIndex(workspace)
    index.create("session-1", "")
    assert index.set_intent_if_empty("session-1", "自动标题") is True
    assert index.get("session-1").intent == "自动标题"
    assert index.set_intent_if_empty("session-1", "覆盖标题") is False
    assert index.get("session-1").intent == "自动标题"


def test_session_index_sequence_reserves_blocks(tmp_path: Path) -> None:
    """区间预留：区间内序号密集分发，DB 只在预留时写一次。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    index = SessionIndex(workspace)
    index.create("session-1", "intent")

    block_size = SessionIndex._SEQUENCE_BLOCK_SIZE
    values = [index.next_sequence("session-1") for _ in range(block_size + 1)]

    # 区间内连续无空洞，跨区间仍严格递增
    assert values == list(range(1, block_size + 2))
    # 第一个区间预留后 DB 水位为 block_size，用尽后再预留翻倍
    raw = sqlite3.connect(str(workspace / ".sessions.db"))
    row = raw.execute(
        "SELECT last_sequence FROM sessions WHERE id=?", ("session-1",)
    ).fetchone()
    raw.close()
    assert int(row[0]) == block_size * 2


def test_session_index_next_sequence_unknown_session(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    index = SessionIndex(workspace)

    with pytest.raises(KeyError):
        index.next_sequence("missing-session")


def test_persistent_session_uses_local_user_home_when_no_registered_home(
    tmp_path: Path,
) -> None:
    manager = SessionManager(tmp_path / "workspace")
    manager.create_session("session-1", "intent", user_id="-1")

    assert manager.sandbox_workspace_for_session("session-1") == (
        tmp_path / "workspace" / "users" / "-1" / "智能助手工作空间" / "session-1"
    )


def test_persistent_session_uses_registered_user_home(tmp_path: Path) -> None:
    manager = SessionManager(tmp_path / "workspace")
    user_home = tmp_path / "users" / "-1"
    manager.create_session("session-1", "intent", user_id="-1")
    manager.register_user_home("-1", user_home)

    assert manager.sandbox_workspace_for_session("session-1") == (
        user_home / "智能助手工作空间" / "session-1"
    )


def test_sandbox_port_readers_separate_session_lease_from_user_block(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from blade_agent.services import sandbox_port_pool

    monkeypatch.setattr(
        sandbox_port_pool, "_can_bind_port", lambda _port, _family: True
    )
    workspace = tmp_path / "workspace"
    manager = SessionManager(workspace)
    session_ids = [f"session-{index}" for index in range(1, 6)]
    for session_id in session_ids:
        manager.create_session(session_id, "intent", user_id="user-1")
    pool = SandboxPortPool(
        workspace / ".sessions.db",
        host_port_start=21000,
        host_port_end=21000 + DEFAULT_USER_BLOCK_SIZE - 1,
    )
    first_block = pool.ensure_user_block("user-1", unavailable_host_ports=set())
    second_block = pool.ensure_user_block("user-1", unavailable_host_ports=set())
    assert second_block == first_block
    user_ports = [port.host_port for port in first_block]
    assert len(user_ports) == DEFAULT_USER_BLOCK_SIZE

    for session_id in session_ids:
        assert [
            port["host_port"] for port in manager.read_sandbox_ports(session_id)
        ] == user_ports
    assert [
        port["host_port"] for port in manager.read_user_sandbox_ports(session_ids[-1])
    ] == user_ports


def test_session_preview_url_is_persisted_per_session(tmp_path: Path) -> None:
    manager = SessionManager(tmp_path / "workspace")
    manager.create_session("session-1", "intent", user_id="user-1")
    manager.create_session("session-2", "intent", user_id="user-1")

    manager.write_preview_url("session-1", "http://localhost:21003/app")
    manager.write_preview_url("session-1", "http://localhost:21004/")

    assert manager.read_preview_url("session-1") == "http://localhost:21004/"
    assert manager.read_preview_url("session-2") is None


def test_delete_session_recovers_readonly_workspace_permissions(tmp_path: Path) -> None:
    manager = SessionManager(tmp_path / "workspace")
    manager.create_session("session-1", "intent")
    session_root = manager.session_root("session-1")
    resource_meta = manager.resource_meta_dir("session-1")
    resource_meta.mkdir(parents=True)
    (resource_meta / "publication.json").write_text("{}", encoding="utf-8")
    readonly_dir = session_root / "workspace" / ".root" / ".agents"
    readonly_dir.mkdir(parents=True)
    readonly_file = readonly_dir / "AGENTS.md"
    readonly_file.write_text("generated by sandbox", encoding="utf-8")
    readonly_file.chmod(0o400)
    readonly_dir.chmod(0o500)

    try:
        assert manager.delete_session("session-1") is True
    finally:
        if readonly_dir.exists():
            readonly_dir.chmod(0o700)
        if readonly_file.exists():
            readonly_file.chmod(0o600)

    assert not (session_root / "workspace").exists()
    assert (session_root / ".blade" / "history").is_dir()  # writer lock root survives deletion
    assert not resource_meta.exists()


def test_delete_session_keeps_index_deleted_when_workspace_cleanup_fails(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    manager = SessionManager(tmp_path / "workspace")
    manager.create_session("session-1", "intent")

    def fail_remove(_path: Path) -> None:
        raise PermissionError("root-owned sandbox file")

    monkeypatch.setattr(manager, "_remove_path", fail_remove)

    assert manager.delete_session("session-1") is True
    assert manager._index.get("session-1") is None


def test_delete_session_keeps_local_persistent_workspace(tmp_path: Path) -> None:
    manager = SessionManager(tmp_path / "workspace")
    manager.create_session("session-1", "intent", user_id="-1")
    persistent_workspace = manager.sandbox_workspace_for_session("session-1")
    (persistent_workspace / "report.txt").write_text(
        "keep until delete", encoding="utf-8"
    )

    assert manager.delete_session("session-1") is True

    assert not (manager.session_root("session-1") / "workspace").exists()
    assert manager.history_dir("session-1").is_dir()  # Go keeps the sidecar inode
    assert persistent_workspace.exists()
    assert (persistent_workspace / "report.txt").read_text(
        encoding="utf-8"
    ) == "keep until delete"


def test_delete_session_keeps_all_registered_persistent_workspaces(
    tmp_path: Path,
) -> None:
    manager = SessionManager(tmp_path / "workspace")
    user_home = tmp_path / "users" / "-1"
    manager.create_session("session-1", "intent", user_id="-1")
    manager.create_session("session-2", "intent", user_id="-1")
    manager.register_user_home("-1", user_home)
    deleted_workspace = manager.sandbox_workspace_for_session("session-1")
    remaining_workspace = manager.sandbox_workspace_for_session("session-2")
    deleted_workspace.mkdir(parents=True, exist_ok=True)
    remaining_workspace.mkdir(parents=True, exist_ok=True)
    (deleted_workspace / "deleted.txt").write_text("deleted", encoding="utf-8")
    (remaining_workspace / "remaining.txt").write_text("remaining", encoding="utf-8")

    assert manager.delete_session("session-1") is True

    assert not (manager.session_root("session-1") / "workspace").exists()
    assert manager.history_dir("session-1").is_dir()  # Go keeps the sidecar inode
    assert deleted_workspace.exists()
    assert (deleted_workspace / "deleted.txt").read_text(encoding="utf-8") == "deleted"
    assert remaining_workspace.exists()
    assert (remaining_workspace / "remaining.txt").read_text(
        encoding="utf-8"
    ) == "remaining"


def test_persistent_sandbox_provider_mounts_local_user_home(tmp_path: Path) -> None:
    engine = _make_engine(tmp_path)
    session_id = engine.create_session("intent", user_id="-1")

    provider = engine._create_sandbox_provider(session_id=session_id)

    assert (
        getattr(provider, "_user_home_host_path")
        == tmp_path / "workspace" / "users" / "-1"
    )
    assert engine.session_manager.sandbox_workspace_for_session(session_id) == (
        tmp_path / "workspace" / "users" / "-1" / "智能助手工作空间" / session_id
    )


def test_local_user_home_is_created_without_authoritative_registration(
    tmp_path: Path,
) -> None:
    engine = _make_engine(tmp_path)

    user_home = engine._ensure_user_home("local-user")

    assert user_home.is_dir()
    assert engine.session_manager.user_home_for_user("local-user") is None


def test_configured_blade_os_does_not_create_local_user_home(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("BLADE_SERVICE_OS_URL", "http://blade-os")
    monkeypatch.setattr(
        engine_runtime_module,
        "_resolve_user_home_uncached",
        lambda *_args: None,
    )
    engine_runtime_module._user_home_fail_cache.clear()
    engine = _make_engine(tmp_path)

    with pytest.raises(engine_runtime_module.UserHomeUnavailableError):
        engine.create_session("intent", user_id="oauth-sub-uuid")

    assert not (tmp_path / "workspace" / "users" / "oauth-sub-uuid").exists()


def test_home_resolution_failure_releases_staged_solution(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = _make_engine(tmp_path)
    solution = engine.solution_registry.get("general_chat")
    released = []
    monkeypatch.setattr(
        engine,
        "solution_for_new_session",
        lambda _ref: (solution, False),
    )
    monkeypatch.setattr(engine, "release_staged_solution", released.append)

    def fail_home(_user_id: str) -> Path:
        raise engine_runtime_module.UserHomeUnavailableError("home unavailable")

    monkeypatch.setattr(engine, "_ensure_user_home", fail_home)

    with pytest.raises(engine_runtime_module.UserHomeUnavailableError):
        engine.create_session(
            "intent",
            user_id="user-1",
            solution_input=CreateWithLatestSolution(
                HubSolutionRef(org="blade", name="remote-demo")
            ),
        )

    assert released == [solution]


@pytest.mark.asyncio
async def test_chat_prepares_user_home_before_runtime_creation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = _make_engine(tmp_path)
    session_id = engine.create_session("intent", user_id="user-1")
    prepare_home = AsyncMock(side_effect=RuntimeError("home unavailable"))
    monkeypatch.setattr(engine, "ensure_user_home_async", prepare_home)

    with pytest.raises(RuntimeError, match="home unavailable"):
        await engine.chat(session_id, "hello")

    prepare_home.assert_awaited_once_with("user-1")


def test_session_index_list_supports_pagination_and_count(tmp_path: Path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    index = SessionIndex(workspace)

    index.create(
        "session-1", "intent 1", user_id="user-1", template_id=TemplateId.DEFAULT
    )
    index.create(
        "session-2", "intent 2", user_id="user-1", template_id=TemplateId.DEFAULT
    )
    index.create(
        "session-3", "intent 3", user_id="user-1", template_id=TemplateId.DEFAULT
    )
    index.create(
        "session-4", "intent 4", user_id="user-2", template_id=TemplateId.DEFAULT
    )

    sessions = index.list(user_id="user-1", limit=2, offset=1)

    assert index.count(user_id="user-1") == 3
    assert [session.id for session in sessions] == ["session-2", "session-1"]


def test_session_index_filters_source_and_snapshot_solution_identities(tmp_path: Path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    index = SessionIndex(workspace)

    index.create(
        "hub-session",
        "Hub",
        solution_ref=HubSolutionRef(org="org-a", name="reviewer"),
    )
    index.create(
        "temporary-session",
        "临时上传",
        solution_identity=SessionSolutionIdentity.from_snapshot("reviewer"),
    )
    index.create(
        "snapshot-with-coordinate",
        "坐标形式的临时上传",
        solution_identity=SessionSolutionIdentity.from_snapshot("org-a/reviewer"),
    )
    index.create(
        "case-sensitive-snapshot",
        "大小写不同",
        solution_identity=SessionSolutionIdentity.from_snapshot("Reviewer"),
    )

    assert [
        item.id
        for item in index.list(solution_filter=SolutionManifestIdFilter("reviewer"))
    ] == ["temporary-session"]
    assert {
        item.id
        for item in index.list(
            solution_filter=SolutionManifestIdFilter("org-a/reviewer")
        )
    } == {
        "hub-session",
        "snapshot-with-coordinate",
    }
    assert [
        item.id
        for item in index.list(
            solution_filter=SolutionSourceFilter(
                HubSolutionRef(org="org-a", name="reviewer")
            )
        )
    ] == ["hub-session"]


def test_session_index_persists_shared_flag(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    index = SessionIndex(workspace)

    created = index.create(
        "session-1", "intent 1", user_id="user-1", template_id=TemplateId.DEFAULT
    )
    assert created.shared is False

    stored = index.get("session-1")
    assert stored is not None
    assert stored.shared is False

    index.update_shared("session-1", True)
    shared = index.get("session-1")
    assert shared is not None
    assert shared.shared is True

    raw = sqlite3.connect(str(workspace / ".sessions.db"))
    row = raw.execute(
        "SELECT shared FROM sessions WHERE id=?", ("session-1",)
    ).fetchone()
    raw.close()
    assert row == (1,)

    index.update_shared("session-1", False)
    unshared = index.get("session-1")
    assert unshared is not None
    assert unshared.shared is False


@pytest.mark.docker
def test_engine_create_session_initializes_skill_data_for_skill_editor_solution(
    tmp_path: Path,
):
    engine = _make_engine(tmp_path)

    session_id = engine.create_session(
        "skill editor", solution_id=TemplateId.SKILL_EDITOR.value
    )

    session = engine.get_session(session_id)
    skill_data = engine.get_session_sandbox(session_id) / "skill_data"
    assert session is not None
    assert session.solution_id == TemplateId.SKILL_EDITOR.value
    assert session.template_id is None
    assert (skill_data / "SKILL.md").is_file()
    assert (
        (skill_data / "SKILL.md")
        .read_text(encoding="utf-8")
        .startswith('---\nname: skill_data\ndescription: "待完善"\n---\n')
    )
    assert (skill_data / ".skill_id").read_text(encoding="utf-8") == "skill_data"
    assert (skill_data / "tools.py").read_text(encoding="utf-8") == "__all__ = []\n"
    assert (skill_data / "resource").is_dir()
    assert (skill_data / "scripts").is_dir()
    assert not any(
        (engine.get_session_sandbox(session_id) / ".agents" / "skills").rglob(
            "SKILL.md"
        )
    )


def test_engine_create_session_rejects_unknown_template_id(tmp_path: Path):
    engine = _make_engine(tmp_path)

    with pytest.raises(ValueError, match="skill_editor_unknown"):
        engine.create_session(
            "unknown skill editor", user_id="user-1", template_id="skill_editor_unknown"
        )


def test_engine_create_session_rejects_solution_and_non_default_template(
    tmp_path: Path,
) -> None:
    engine = _make_engine(tmp_path)

    with pytest.raises(ValueError, match="不能同时填写"):
        engine.create_session(
            "skill editor",
            solution_id=TemplateId.SKILL_EDITOR.value,
            template_id=TemplateId.SHIP_ATTACK,
        )


def test_engine_create_session_retries_on_session_id_collision(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    # SessionIndex.create() 现在经 SQLAlchemy 抛 sqlalchemy.exc.IntegrityError（而非
    # 裸 sqlite3.IntegrityError）；这里验证 _engine_session_create.py 的重试分支
    # 确实能捕获到新异常类型并重试，而不是让它originally未被捕获直接冒泡。
    engine = _make_engine(tmp_path)
    existing_id = "dup-session-id"
    engine.create_session("first", user_id="user-1")
    engine._session_manager.index.create(existing_id, "collides")

    ids = iter([existing_id, "fresh-session-id"])
    monkeypatch.setattr(session_create_module, "short_session_id", lambda: next(ids))

    session_id = engine.create_session("second", user_id="user-1")
    assert session_id == "fresh-session-id"


def test_engine_create_session_rolls_back_when_solution_init_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    engine = _make_engine(tmp_path)
    session_id = "skill-editor-fail"

    monkeypatch.setattr(session_create_module, "short_session_id", lambda: session_id)

    def _raise_on_init(*_args, **_kwargs) -> None:
        raise RuntimeError("boom")

    monkeypatch.setattr(engine, "_run_solution_init", _raise_on_init)

    with pytest.raises(RuntimeError, match="boom"):
        engine.create_session(
            "skill editor", user_id="user-1", solution_id=TemplateId.SKILL_EDITOR.value
        )

    assert engine.get_session(session_id) is None
    assert not (engine.get_session_sandbox(session_id)).exists()


def test_engine_create_session_rolls_back_when_workspace_binding_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = _make_engine(tmp_path)
    session_id = "workspace-binding-fail"
    monkeypatch.setattr(session_create_module, "short_session_id", lambda: session_id)
    runtime_index = SessionRuntimeIndex(engine.session_manager.workspace)
    engine._session_runtime_index = runtime_index

    def fail_binding(created_session_id: str, _workspace: Path) -> None:
        runtime_index.bind(created_session_id, "daemon", "desktop-a")
        raise RuntimeError("binding failed")

    with pytest.raises(RuntimeError, match="binding failed"):
        engine.create_session(
            "project session",
            user_id="user-1",
            workspace_path="/root/projects/app",
            pre_workspace_hook=fail_binding,
        )

    assert engine.get_session(session_id) is None
    assert runtime_index.get(session_id) is None


def test_engine_binds_runtime_before_solution_initialization(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = _make_engine(tmp_path)
    bound = False

    def bind_runtime(_session_id: str, _workspace: Path) -> None:
        nonlocal bound
        bound = True

    def assert_bound_before_init(
        _session_id: str,
        _solution: object,
        _biz_role_id: str | None,
    ) -> None:
        assert bound is True

    monkeypatch.setattr(engine, "_run_solution_init", assert_bound_before_init)

    created = engine.create_session(
        "desktop solution",
        session_id="daemon-solution-session",
        user_id="user-1",
        solution_id=TemplateId.SKILL_EDITOR.value,
        workspace_path=r"C:\Users\alice\workspace",
        materialize_workspace=False,
        pre_workspace_hook=bind_runtime,
    )

    assert created == "daemon-solution-session"


def test_engine_project_session_does_not_materialize_default_workspace(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = _make_engine(tmp_path)
    session_id = "daemon-project-session"
    monkeypatch.setattr(session_create_module, "short_session_id", lambda: session_id)
    project_workspace = r"C:\Users\alice\projects\portal"

    created = engine.create_session(
        "project session",
        user_id="user-1",
        workspace_path=project_workspace,
        materialize_workspace=False,
    )

    assert created == session_id
    session = engine.get_session(session_id)
    assert session is not None
    assert session.workspace_path == project_workspace
    default_workspace = engine.session_manager.default_workspace_for_session(session_id)
    assert default_workspace is not None
    assert not default_workspace.exists()


def test_session_local_solution_survives_restart(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = _make_engine(tmp_path)

    def write_solution(parent: Path, prompt: str) -> Path:
        root = parent / "custom-resume"
        role = root / "roles" / "resume-writer"
        role.mkdir(parents=True)
        (root / "solution.yaml").write_text(
            "\n".join(
                [
                    "id: custom-resume",
                    "name: Custom Resume",
                    "manifest_version: 3",
                    "version: 0.1.0",
                    "layout_type: default",
                    "skill_tools_enabled: false",
                    "roles:",
                    "  - resume-writer",
                    "",
                ]
            ),
            encoding="utf-8",
        )
        (role / "role.yaml").write_text(
            "id: resume-writer\nname: Resume Writer\nversion: 0.1.0\n",
            encoding="utf-8",
        )
        (role / "AGENTS.md.j2").write_text(prompt, encoding="utf-8")
        return root

    uploaded_dir = write_solution(tmp_path / "uploaded", "uploaded prompt")
    uploaded = engine.solution_registry.load_from_dir(uploaded_dir)
    session_id = engine.create_session(
        "resume",
        user_id="user-1",
        biz_role_id="resume-writer",
        session_solution=uploaded,
    )
    session_info = engine.get_session(session_id)
    assert session_info is not None
    assert session_info.solution_id == "custom-resume"
    assert session_info.solution_ref is None
    snapshot = engine.session_manager.blade_meta_dir(session_id) / "session-solution"
    assert (snapshot / "solution.yaml").is_file()
    assert (
        snapshot / "roles" / "resume-writer" / "AGENTS.md.j2"
    ).read_text() == "uploaded prompt"
    assert (
        engine.session_manager.read_session_setup_snapshot(session_id)["prompt_source"]
        == "uploaded prompt"
    )

    # 模拟 Server 重启丢失 session-local 内存，随后只能从会话快照恢复。
    engine._session_local_solutions.pop(session_id, None)

    restored = engine.get_session_solution(session_id)
    assert restored is not None
    assert restored.source_dir == snapshot.resolve()
    assert engine._is_registry_allowed(session_id) is False

    resolved_for_chat = engine.get_session_solution(session_id)
    assert resolved_for_chat is not None
    assert resolved_for_chat.source_dir == snapshot.resolve()

    updated_dir = write_solution(tmp_path / "updated", "updated prompt")
    updated = engine.solution_registry.load_from_dir(updated_dir)
    updated_identity = SessionSolutionIdentity.from_snapshot(updated.id)

    def fail_setup_snapshot(*_args, **_kwargs) -> None:
        raise RuntimeError("failed")

    with monkeypatch.context() as patch:
        patch.setattr(
            engine,
            "_write_session_setup_snapshot",
            fail_setup_snapshot,
        )
        with pytest.raises(RuntimeError, match="failed"):
            engine.replace_session_solution_snapshot(
                session_id,
                updated,
                solution_identity=updated_identity,
                biz_role_id="resume-writer",
            )
    assert (
        snapshot / "roles" / "resume-writer" / "AGENTS.md.j2"
    ).read_text() == "uploaded prompt"

    engine.replace_session_solution_snapshot(
        session_id,
        updated,
        solution_identity=updated_identity,
        biz_role_id="resume-writer",
    )
    assert (
        snapshot / "roles" / "resume-writer" / "AGENTS.md.j2"
    ).read_text() == "updated prompt"
    assert (
        engine.session_manager.read_session_setup_snapshot(session_id)["prompt_source"]
        == "updated prompt"
    )
    engine._session_local_solutions.pop(session_id, None)
    refreshed = engine.get_session_solution(session_id)
    assert refreshed is not None
    assert (
        refreshed.source_dir / "roles" / "resume-writer" / "AGENTS.md.j2"
    ).read_text() == "updated prompt"

    engine._session_local_solutions.pop(session_id, None)
    shutil.rmtree(snapshot)
    with pytest.raises(CorruptedSessionError, match="缺少不可变的 Solution 快照"):
        engine.get_session_solution(session_id)


def test_session_solution_restore_does_not_require_live_imported_skill(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    skills_path = tmp_path / "skills"
    skills_path.mkdir()
    _write_skill_doc(
        skills_path,
        make_skill_disk_path("partner", "review"),
        "partner/review",
        "Partner review",
    )
    engine = Engine(
        skill_source_paths=[skills_path],
        workspace_path=tmp_path / "workspace",
        config=EngineConfig(
            model="test-model",
            api_key="test-key",
            base_url="http://example.com",
        ),
        download_cache_path=skills_path,
    )
    solution_dir = tmp_path / "uploaded" / "custom-resume"
    role_dir = solution_dir / "roles" / "default"
    role_dir.mkdir(parents=True)
    (solution_dir / "solution.yaml").write_text(
        "\n".join(
            [
                "id: custom-resume",
                "name: Custom Resume",
                "manifest_version: 3",
                "version: 0.1.0",
                "layout_type: default",
                "imported_skills:",
                "  - partner/review",
                "roles:",
                "  - default",
            ]
        ),
        encoding="utf-8",
    )
    (role_dir / "role.yaml").write_text(
        "id: default\nname: Default\nversion: 0.1.0\n",
        encoding="utf-8",
    )
    solution = engine.solution_registry.load_from_dir(
        solution_dir,
        skill_registry=engine._skill_registry,
    )

    def download_imported(skill_id, target_root, *, registry_token):
        assert skill_id == "partner/review"
        assert registry_token == "user-token"
        target = target_root / make_skill_disk_path("partner", "review")
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copytree(skills_path / make_skill_disk_path("partner", "review"), target)
        from blade_agent.host.skills import SkillMeta

        return SkillMeta(skill_id=skill_id)

    monkeypatch.setattr(engine._skill_registry, "download_skill", download_imported)
    engine.set_solution_import_token_resolver(lambda _user_id: "user-token")
    session_id = engine.create_session(
        "resume",
        user_id="user-1",
        session_solution=solution,
    )
    session_skill = (
        engine.session_manager.sandbox_skill_root(session_id)
        / make_skill_disk_path("partner", "review")
        / "SKILL.md"
    )
    assert session_skill.is_file()

    before = engine.session_manager.index.count(user_id="user-1")
    monkeypatch.setattr(
        engine._skill_registry, "download_skill", lambda *_args, **_kwargs: None
    )
    with pytest.raises(SolutionLoadError, match="partner/review"):
        engine.create_session(
            "denied",
            user_id="user-1",
            registry_token="denied-token",
            session_solution=solution,
        )
    assert engine.session_manager.index.count(user_id="user-1") == before

    engine._session_local_solutions.pop(session_id, None)
    monkeypatch.setattr(engine._skill_registry, "has", lambda _skill_id: False)
    monkeypatch.setattr(
        engine._skill_registry,
        "download_skill",
        lambda *_args, **_kwargs: pytest.fail("replay must use the Skill snapshot"),
    )

    restored = engine.get_session_solution(session_id)

    assert restored is not None
    assert restored.source_dir.name == "session-solution"

    replay_id = engine.create_replay_session(session_id, user_id="user-1")
    replay_skill = (
        engine.session_manager.sandbox_skill_root(replay_id)
        / make_skill_disk_path("partner", "review")
        / "SKILL.md"
    )
    assert replay_skill.read_text(encoding="utf-8") == session_skill.read_text(
        encoding="utf-8"
    )

    engine._session_local_solutions.pop(session_id, None)
    session_skill.unlink()
    with pytest.raises(CorruptedSessionError, match="技能快照已损坏"):
        engine.get_session_solution(session_id)


def test_archived_hub_solution_snapshot_preserves_registry_coordinate(
    tmp_path: Path,
) -> None:
    engine = _make_engine(tmp_path)
    snapshot_dir = tmp_path / "archive" / "session-solution"
    role_dir = snapshot_dir / "roles" / "default"
    role_dir.mkdir(parents=True)
    (snapshot_dir / "solution.yaml").write_text(
        "\n".join(
            [
                "id: org-a/archived-demo",
                "name: Archived Demo",
                "manifest_version: 3",
                "version: 1.2.3",
                "layout_type: default",
                "roles:",
                "  - default",
            ]
        ),
        encoding="utf-8",
    )
    (role_dir / "role.yaml").write_text(
        "id: default\nname: Default\nversion: 1.2.3\n",
        encoding="utf-8",
    )

    solution = engine.load_solution_snapshot(
        "archived-demo",
        snapshot_dir,
        registry_id="org-a/archived-demo",
    )
    session_id = engine.create_session(
        "imported",
        user_id="user-1",
        session_solution=solution,
        defer_solution_init=True,
    )

    setup = engine.session_manager.read_session_setup_snapshot(session_id)
    assert setup is not None
    assert setup["solution_identity"] == {
        "solution_id": "org-a/archived-demo",
        "source_ref": {
            "source": "hub",
            "org": "org-a",
            "name": "archived-demo",
        },
    }
    assert engine.get_session_solution(session_id) is not None
    assert engine.get_session_solution(session_id).version == "1.2.3"


def test_engine_refreshes_nonbuiltin_solution_for_every_new_session(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = _make_engine(tmp_path)
    versions = iter(("1.0.0", "2.0.0"))
    downloads: list[str] = []
    staging_roots: list[Path] = []

    def _download(coord, *, user_solutions_root: Path) -> str:
        downloads.append(f"{coord.org}/{coord.name}")
        staging_roots.append(user_solutions_root)
        version = next(versions)
        source = user_solutions_root / "remote-demo"
        if source.exists():
            shutil.rmtree(source)
        role = source / "roles" / "default"
        role.mkdir(parents=True)
        (source / "solution.yaml").write_text(
            "\n".join(
                [
                    "id: blade/remote-demo",
                    "name: Remote Demo",
                    "manifest_version: 3",
                    f"version: {version}",
                    "layout_type: solution-app",
                    "preview:",
                    "  url: /remote-preview",
                    "  title: Remote Preview",
                    "roles:",
                    "  - default",
                ]
            ),
            encoding="utf-8",
        )
        (role / "role.yaml").write_text(
            f"id: default\nname: Default\nversion: {version}\n",
            encoding="utf-8",
        )
        (source / "ui.json").write_text(
            '{"branding":{"name":"Remote App"}}',
            encoding="utf-8",
        )
        return "remote-demo"

    monkeypatch.setattr(
        "blade_agent.host.solutions.remote_sync.download_and_unpack",
        _download,
    )

    first = engine.create_session("first", solution_id="blade/remote-demo")
    second = engine.create_session("second", solution_id="blade/remote-demo")

    assert downloads == ["blade/remote-demo", "blade/remote-demo"]
    assert all(not root.exists() for root in staging_roots)
    for session_id, version in ((first, "1.0.0"), (second, "2.0.0")):
        snapshot = (
            engine.session_manager.blade_meta_dir(session_id) / "session-solution"
        )
        assert f"version: {version}" in (snapshot / "solution.yaml").read_text()
        restored = engine.get_session_solution(session_id)
        assert restored.source_dir == snapshot.resolve()
        assert restored.id == "blade/remote-demo"
        assert restored.package_name == "remote-demo"
        assert restored.ref is not None
        assert restored.ref.org == "blade"
        assert restored.ref.name == "remote-demo"
        assert restored.preview == {
            "url": "/remote-preview",
            "title": "Remote Preview",
        }
        assert restored.ui_config == {"branding": {"name": "Remote App"}}
        system_prompt, _model, _thinking = engine._build_session_prompt_context(
            session_id
        )
        assert isinstance(system_prompt, str)


def test_solution_editor_output_does_not_replace_its_runtime_solution(
    tmp_path: Path,
) -> None:
    engine = _make_engine(tmp_path)
    session_id = "solution-editor-session"
    engine.session_manager.index.create(
        session_id,
        "edit",
        user_id="user-1",
        solution_id="solution_generate",
        biz_role_id="default",
    )

    workspace = engine.session_manager.sandbox_workspace_for_session(session_id)
    output = workspace / "solution_name"
    output.mkdir(parents=True)
    (output / "solution.yaml").write_text(
        "id: my-solution\nname: My Solution\nmanifest_version: 3\nversion: 0.1.0\nroles: []\n",
        encoding="utf-8",
    )
    engine._session_local_solutions.pop(session_id, None)

    solution = engine.get_session_solution(session_id)
    assert solution is not None
    assert solution.id == "solution_generate"
    migrated_skill_root = engine.session_manager.sandbox_skill_root(session_id)
    assert (migrated_skill_root / ".sources.json").is_file()
    assert (
        migrated_skill_root / "builtin" / "solution_generate_guide" / "SKILL.md"
    ).is_file()


def test_builtin_solution_resume_upgrades_managed_runtime_snapshot(
    tmp_path: Path,
) -> None:
    engine = _make_engine(tmp_path)
    session_id = engine.create_session(
        "generate",
        user_id="user-1",
        solution_id="solution_generate",
        biz_role_id="default",
        defer_solution_init=True,
    )
    skill_root = engine.session_manager.sandbox_skill_root(session_id)
    required_skill = skill_root / "builtin" / "solution_generate_guide" / "SKILL.md"
    assert required_skill.is_file()
    required_skill.unlink()
    skill_root.joinpath(".sources.json").write_text(
        '{"version":1,"synced_from_sources":["external/managed"]}',
        encoding="utf-8",
    )
    user_skill = skill_root / "user" / "notes" / "SKILL.md"
    user_skill.parent.mkdir(parents=True)
    user_skill.write_text("# keep me", encoding="utf-8")
    stale_setup = engine.session_manager.read_session_setup_snapshot(session_id)
    assert stale_setup is not None
    stale_setup["prompt_source"] = "stale prompt"
    stale_setup["solution_version"] = "0.0.1"
    engine.session_manager.write_session_setup_snapshot(session_id, stale_setup)
    engine._session_local_solutions.pop(session_id, None)

    solution = engine.get_session_solution(session_id)

    assert solution is not None
    assert required_skill.is_file()
    assert user_skill.read_text(encoding="utf-8") == "# keep me"
    upgraded_setup = engine.session_manager.read_session_setup_snapshot(session_id)
    assert upgraded_setup is not None
    current_role = solution.role("default")
    assert upgraded_setup["prompt_source"] == (
        current_role.setup_dir / "AGENTS.md.j2"
    ).read_text(encoding="utf-8")
    assert upgraded_setup["solution_version"] == solution.version
    managed_manifest = json.loads(
        (skill_root / ".sources.json").read_text(encoding="utf-8")
    )
    assert (
        "builtin/solution_generate_guide" in managed_manifest["solution_managed_skills"]
    )
    assert managed_manifest["synced_from_sources"] == ["external/managed"]

    obsolete_skill = skill_root / "obsolete-managed" / "SKILL.md"
    obsolete_skill.parent.mkdir()
    obsolete_skill.write_text("# obsolete", encoding="utf-8")
    managed_manifest["solution_managed_skills"].append("obsolete-managed")
    managed_manifest.pop("builtin_solution_generation", None)
    (skill_root / ".sources.json").write_text(
        json.dumps(managed_manifest),
        encoding="utf-8",
    )

    engine.get_session_solution(session_id)

    assert not obsolete_skill.exists()
    assert user_skill.is_file()


def test_create_from_old_app_dev_snapshot_adds_new_builtin_skills(
    tmp_path: Path,
) -> None:
    engine = _make_engine(tmp_path)
    source_session_id = engine.create_session(
        "old app dev",
        user_id="user-1",
        solution_id="app-dev",
        biz_role_id="default",
        defer_solution_init=True,
    )
    solution = engine.solution_registry.get("app-dev")
    source_skill_root = engine.session_manager.sandbox_skill_root(source_session_id)
    shutil.rmtree(source_skill_root / "publish")
    shutil.rmtree(source_skill_root / "pocketbase")
    source_skill_root.joinpath(".sources.json").write_text(
        '{"version":1,"synced_from_sources":[]}',
        encoding="utf-8",
    )
    _write_skill_doc(
        source_skill_root,
        Path("user") / "notes",
        "user/notes",
        "用户笔记",
    )

    session_id = engine.create_session(
        "import old builtin",
        user_id="user-1",
        biz_role_id="default",
        solution_input=CreateFromSessionSnapshot(
            solution=solution,
            solution_identity=SessionSolutionIdentity.from_source_ref(
                BuiltinSolutionRef(name="app-dev")
            ),
            skill_snapshot_root=source_skill_root,
        ),
        defer_solution_init=True,
    )

    skill_root = engine.session_manager.sandbox_skill_root(session_id)
    assert (skill_root / "publish" / "SKILL.md").is_file()
    assert (skill_root / "pocketbase" / "SKILL.md").is_file()
    assert (skill_root / "user" / "notes" / "SKILL.md").is_file()


def test_builtin_solution_upgrade_rolls_back_skills_when_setup_write_fails(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = _make_engine(tmp_path)
    session_id = engine.create_session(
        "generate",
        user_id="user-1",
        solution_id="solution_generate",
        biz_role_id="default",
        defer_solution_init=True,
    )
    skill_root = engine.session_manager.sandbox_skill_root(session_id)
    required_skill = skill_root / "builtin" / "solution_generate_guide" / "SKILL.md"
    required_skill.unlink()
    manifest_path = skill_root / ".sources.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest.pop("builtin_solution_generation", None)
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    setup_before = engine.session_manager.read_session_setup_snapshot(session_id)
    assert setup_before is not None
    engine._session_local_solutions.pop(session_id, None)

    def fail_setup_write(*_args, **_kwargs) -> None:
        raise RuntimeError("setup write failed")

    monkeypatch.setattr(engine, "_write_session_setup_snapshot", fail_setup_write)

    with pytest.raises(RuntimeError, match="setup write failed"):
        engine.get_session_solution(session_id)

    assert not required_skill.exists()
    assert (
        engine.session_manager.read_session_setup_snapshot(session_id) == setup_before
    )


@pytest.mark.skipif(sys.platform == "win32", reason="requires directory symlinks")
def test_builtin_solution_upgrade_rejects_preserved_skill_symlinks(
    tmp_path: Path,
) -> None:
    engine = _make_engine(tmp_path)
    session_id = engine.create_session(
        "generate",
        user_id="user-1",
        solution_id="solution_generate",
        biz_role_id="default",
        defer_solution_init=True,
    )
    skill_root = engine.session_manager.sandbox_skill_root(session_id)
    external = tmp_path / "host-sensitive"
    external.mkdir()
    (external / "secret.txt").write_text("secret", encoding="utf-8")
    (skill_root / "linked-host-data").symlink_to(external, target_is_directory=True)
    skill_root.joinpath(".sources.json").write_text(
        '{"version":1,"synced_from_sources":[],"solution_managed_skills":[]}',
        encoding="utf-8",
    )
    engine._session_local_solutions.pop(session_id, None)

    with pytest.raises(CorruptedSessionError, match="symlink.*linked-host-data"):
        engine.get_session_solution(session_id)

    assert (skill_root / "linked-host-data").is_symlink()
    assert (external / "secret.txt").read_text(encoding="utf-8") == "secret"


def _builtin_upgrade_recovery_paths(skill_root: Path) -> tuple[Path, Path]:
    return (
        skill_root.with_name(f".{skill_root.name}.builtin-upgrade.json"),
        skill_root.with_name(f".{skill_root.name}.builtin-upgrade-backup"),
    )


def test_builtin_solution_upgrade_recovers_when_original_root_did_not_exist(
    tmp_path: Path,
) -> None:
    engine = _make_engine(tmp_path)
    session_id = engine.create_session(
        "generate",
        user_id="user-1",
        solution_id="solution_generate",
        biz_role_id="default",
        defer_solution_init=True,
    )
    skill_root = engine.session_manager.sandbox_skill_root(session_id)
    state_path, backup_root = _builtin_upgrade_recovery_paths(skill_root)
    shutil.rmtree(skill_root)
    state_path.write_text(
        '{"version":2,"phase":"replacing","root_existed":false,"setup_existed":true}',
        encoding="utf-8",
    )
    engine._session_local_solutions.pop(session_id, None)

    solution = engine.get_session_solution(session_id)

    assert solution is not None
    assert (skill_root / "builtin" / "solution_generate_guide" / "SKILL.md").is_file()
    assert not backup_root.exists()
    assert not state_path.exists()


def test_builtin_solution_upgrade_recovery_restores_setup_before_retry(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = _make_engine(tmp_path)
    session_id = engine.create_session(
        "generate",
        user_id="user-1",
        solution_id="solution_generate",
        biz_role_id="default",
        defer_solution_init=True,
    )
    skill_root = engine.session_manager.sandbox_skill_root(session_id)
    state_path, backup_root = _builtin_upgrade_recovery_paths(skill_root)
    setup_path = (
        engine.session_manager.blade_meta_dir(session_id) / "session-setup.json"
    )
    setup_backup = setup_path.with_name(f".{setup_path.name}.builtin-upgrade-backup")
    old_setup = setup_path.read_bytes()
    setup_backup.write_bytes(old_setup)
    shutil.copytree(skill_root, backup_root)
    manifest_path = backup_root / ".sources.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest.pop("builtin_solution_generation", None)
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    (skill_root / "partial-upgrade").mkdir()
    engine.session_manager.write_session_setup_snapshot(
        session_id, {"version": 1, "prompt_source": "new prompt"}
    )
    state_path.write_text(
        '{"version":2,"phase":"replacing","root_existed":true,"setup_existed":true}',
        encoding="utf-8",
    )
    engine._session_local_solutions.pop(session_id, None)

    def stop_after_recovery(**_kwargs: object) -> None:
        raise RuntimeError("stop after recovery")

    monkeypatch.setattr(
        engine, "upgrade_builtin_solution_skill_snapshot", stop_after_recovery
    )

    with pytest.raises(RuntimeError, match="stop after recovery"):
        engine.get_session_solution(session_id)

    assert setup_path.read_bytes() == old_setup
    assert not (skill_root / "partial-upgrade").exists()


def test_builtin_solution_generation_skips_copy_in_new_engine_process_model(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = _make_engine(tmp_path)
    session_id = engine.create_session(
        "generate",
        user_id="user-1",
        solution_id="solution_generate",
        biz_role_id="default",
        defer_solution_init=True,
    )
    skill_root = engine.session_manager.sandbox_skill_root(session_id)
    manifest = json.loads((skill_root / ".sources.json").read_text(encoding="utf-8"))
    assert manifest["builtin_solution_generation"] == {
        "solution_id": "solution_generate",
        "solution_version": engine.solution_registry.get("solution_generate").version,
        "role_id": "default",
        "role_version": engine.solution_registry.get("solution_generate")
        .role("default")
        .version,
    }

    second_engine = Engine(
        skill_source_paths=[tmp_path / "skills"],
        workspace_path=tmp_path / "workspace",
        config=EngineConfig(
            model="test-model",
            api_key="test-key",
            base_url="http://example.com",
        ),
        download_cache_path=tmp_path / "skills",
    )
    import blade_agent.host._engine_session_state as session_state

    real_copytree = session_state.shutil.copytree

    def reject_full_tree_copy(
        src: object, dst: object, *args: object, **kwargs: object
    ):
        if Path(src) == skill_root:
            raise AssertionError("same generation must not stage the full Skill tree")
        return real_copytree(src, dst, *args, **kwargs)

    monkeypatch.setattr(session_state.shutil, "copytree", reject_full_tree_copy)
    invalidated: list[Path] = []
    monkeypatch.setattr(
        second_engine._skill_registry,
        "invalidate_session_skills",
        invalidated.append,
    )

    assert second_engine.get_session_solution(session_id) is not None
    assert invalidated == [skill_root]


def test_builtin_solution_same_generation_repairs_incomplete_snapshot(
    tmp_path: Path,
) -> None:
    """改了 local_skills 却没 bump version 时,旧会话的快照要能自己补齐。"""
    engine = _make_engine(tmp_path)
    session_id = engine.create_session(
        "generate",
        user_id="user-1",
        solution_id="solution_generate",
        biz_role_id="default",
        defer_solution_init=True,
    )
    skill_root = engine.session_manager.sandbox_skill_root(session_id)
    required_skill = skill_root / "builtin" / "solution_generate_guide" / "SKILL.md"
    required_skill.unlink()
    engine._session_local_solutions.pop(session_id, None)

    assert engine.get_session_solution(session_id) is not None

    assert required_skill.is_file()


@pytest.mark.asyncio
async def test_async_session_skill_mutation_runs_off_event_loop(
    tmp_path: Path,
) -> None:
    engine = _make_engine(tmp_path)
    session_id = engine.create_session("async mutation", user_id="user-1")
    event_loop_thread = threading.get_ident()

    mutation_thread = await engine.run_session_skill_mutation_async(
        session_id, threading.get_ident
    )

    assert mutation_thread != event_loop_thread


def test_builtin_solution_upgrade_recovers_backup_when_root_is_missing(
    tmp_path: Path,
) -> None:
    engine = _make_engine(tmp_path)
    session_id = engine.create_session(
        "generate",
        user_id="user-1",
        solution_id="solution_generate",
        biz_role_id="default",
        defer_solution_init=True,
    )
    skill_root = engine.session_manager.sandbox_skill_root(session_id)
    user_skill = skill_root / "user" / "notes" / "SKILL.md"
    user_skill.parent.mkdir(parents=True)
    user_skill.write_text("# keep me", encoding="utf-8")
    state_path, backup_root = _builtin_upgrade_recovery_paths(skill_root)
    skill_root.rename(backup_root)
    state_path.write_text(
        '{"version":1,"phase":"replacing"}',
        encoding="utf-8",
    )
    engine._session_local_solutions.pop(session_id, None)

    engine.get_session_solution(session_id)

    assert user_skill.read_text(encoding="utf-8") == "# keep me"
    assert not backup_root.exists()
    assert not state_path.exists()


def test_builtin_solution_upgrade_rolls_back_uncommitted_root_when_backup_exists(
    tmp_path: Path,
) -> None:
    engine = _make_engine(tmp_path)
    session_id = engine.create_session(
        "generate",
        user_id="user-1",
        solution_id="solution_generate",
        biz_role_id="default",
        defer_solution_init=True,
    )
    skill_root = engine.session_manager.sandbox_skill_root(session_id)
    user_skill = skill_root / "user" / "notes" / "SKILL.md"
    user_skill.parent.mkdir(parents=True)
    user_skill.write_text("# keep me", encoding="utf-8")
    state_path, backup_root = _builtin_upgrade_recovery_paths(skill_root)
    shutil.copytree(skill_root, backup_root)
    partial = skill_root / "partial-upgrade" / "SKILL.md"
    partial.parent.mkdir()
    partial.write_text("# discard me", encoding="utf-8")
    state_path.write_text(
        '{"version":1,"phase":"replacing"}',
        encoding="utf-8",
    )
    engine._session_local_solutions.pop(session_id, None)

    engine.get_session_solution(session_id)

    assert user_skill.read_text(encoding="utf-8") == "# keep me"
    assert not partial.exists()
    assert not backup_root.exists()
    assert not state_path.exists()


def test_builtin_solution_upgrade_keeps_committed_root_when_backup_exists(
    tmp_path: Path,
) -> None:
    engine = _make_engine(tmp_path)
    session_id = engine.create_session(
        "generate",
        user_id="user-1",
        solution_id="solution_generate",
        biz_role_id="default",
        defer_solution_init=True,
    )
    skill_root = engine.session_manager.sandbox_skill_root(session_id)
    state_path, backup_root = _builtin_upgrade_recovery_paths(skill_root)
    shutil.copytree(skill_root, backup_root)
    committed_skill = skill_root / "user" / "committed" / "SKILL.md"
    committed_skill.parent.mkdir(parents=True)
    committed_skill.write_text("# committed", encoding="utf-8")
    backup_only = backup_root / "user" / "backup-only" / "SKILL.md"
    backup_only.parent.mkdir(parents=True)
    backup_only.write_text("# old", encoding="utf-8")
    state_path.write_text(
        '{"version":1,"phase":"committed"}',
        encoding="utf-8",
    )
    engine._session_local_solutions.pop(session_id, None)

    engine.get_session_solution(session_id)

    assert committed_skill.read_text(encoding="utf-8") == "# committed"
    assert not (skill_root / "user" / "backup-only").exists()
    assert not backup_root.exists()
    assert not state_path.exists()


def test_normalize_template_prefix_only_trims_values() -> None:
    assert normalize_template_prefix(" skill_editor ") == "skill_editor"
    assert normalize_template_prefix("") is None


# ---------------------------------------------------------------------------
# ship-attack v2：bound_skill_id 字段与 bind_skill_once 原子 UPDATE
# ---------------------------------------------------------------------------


def test_session_index_adds_bound_skill_id_column_on_old_schema(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    db_path = workspace / ".sessions.db"

    conn = sqlite3.connect(str(db_path))
    conn.execute(
        """
        CREATE TABLE sessions (
            id TEXT PRIMARY KEY,
            intent TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'created',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            plan_summary TEXT
        )
        """
    )
    conn.execute(
        "INSERT INTO sessions (id, intent, status, created_at, updated_at, plan_summary) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        (
            "legacy-session",
            "legacy",
            "created",
            "2026-04-05T00:00:00+00:00",
            "2026-04-05T00:00:00+00:00",
            None,
        ),
    )
    conn.commit()
    conn.close()

    index = SessionIndex(workspace)
    raw = sqlite3.connect(str(db_path))
    cols = {row[1] for row in raw.execute("PRAGMA table_info(sessions)").fetchall()}
    raw.close()
    assert "bound_skill_id" in cols

    legacy = index.get("legacy-session")
    assert legacy is not None
    assert legacy.bound_skill_id is None


def test_session_index_bind_skill_once_is_atomic_and_idempotent(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    index = SessionIndex(workspace)

    index.create("s1", "placeholder intent", user_id="u1")
    assert index.get("s1").bound_skill_id is None

    first = index.bind_skill_once("s1", "skill-a", intent="Skill A 显示名")
    assert first is True
    fetched = index.get("s1")
    assert fetched.bound_skill_id == "skill-a"
    assert fetched.intent == "Skill A 显示名"

    # 二次调用不同 skill_id：被 WHERE bound_skill_id IS NULL 过滤，返回 False 不覆盖
    second = index.bind_skill_once("s1", "skill-b", intent="Skill B 显示名")
    assert second is False
    fetched2 = index.get("s1")
    assert fetched2.bound_skill_id == "skill-a"
    assert fetched2.intent == "Skill A 显示名"


def test_session_index_create_default_leaves_bound_skill_id_null(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    index = SessionIndex(workspace)

    info = index.create("s1", "intent", user_id="u1")
    assert info.bound_skill_id is None
    fetched = index.get("s1")
    assert fetched is not None
    assert fetched.bound_skill_id is None


# ---------------------------------------------------------------------------
# Engine.set_bound_skill：写 snapshot + 原子 UPDATE + 幂等
# ---------------------------------------------------------------------------


def _write_demo_skill(
    skills_root: Path, skill_id: str | Path = make_skill_disk_path("demo", "skill")
) -> None:
    import textwrap

    demo = skills_root / skill_id
    demo.mkdir(parents=True)
    (demo / "SKILL.md").write_text(
        textwrap.dedent(
            """\
            ---
            name: demo/skill
            description: 测试绑定
            stages:
              - id: planning
                name: 前置规划
                steps:
                  - {n: 1, label: 态势分析}
            ---
            body
            """
        ).strip()
        + "\n",
        encoding="utf-8",
    )


class _StubLLM:
    default_model = "default-model"


def _build_engine(tmp_path: Path) -> tuple[object, Path]:
    from blade_agent.host.engine import Engine
    from blade_agent.host.llm import EngineConfig

    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir()
    skills.mkdir()
    _write_demo_skill(skills)
    engine = Engine(
        (skills,),
        workspace,
        EngineConfig(model="test-model"),
        llm_client=_StubLLM(),
    )
    return engine, workspace


def test_engine_create_session_without_primary_skill_writes_no_snapshot(
    tmp_path: Path,
) -> None:
    engine, workspace = _build_engine(tmp_path)

    session_id = engine.create_session("intent", user_id="u1")

    info = engine.get_session(session_id)
    assert info is not None
    assert info.primary_skill_id is None
    assert info.bound_skill_id is None
    snapshot_path = workspace / session_id / ".blade" / "primary-skill.json"
    assert not snapshot_path.exists()


def test_engine_default_session_uses_general_chat_solution(tmp_path: Path) -> None:
    engine, _workspace = _build_engine(tmp_path)

    session_id = engine.create_session("intent", user_id="u1")

    info = engine.get_session(session_id)
    assert info is not None
    assert info.solution_id == "general_chat"
    assert info.biz_role_id == "default"
    assert info.template_id is None
    snapshot = engine.session_manager.read_session_setup_snapshot(session_id)
    assert snapshot is not None
    assert snapshot["solution_identity"] == {
        "solution_id": "general_chat",
        "source_ref": {
            "source": "builtin",
            "name": "general_chat",
        },
    }
    assert snapshot["solution_version"] == "0.1.0"
    assert not (
        engine.session_manager.blade_meta_dir(session_id) / "session-solution"
    ).exists()
    # 最新 PromptBuilder 约定业务 Solution 才接管完整 prompt；
    # general_chat 保持空快照并继续使用平台默认 prompt。
    assert snapshot["prompt_source"] == ""
    system_prompt, _model, _thinking = engine._build_session_prompt_context(session_id)
    assert "## 行为约束" in system_prompt
    assert "Blade 平台能力统一通过 `blade` CLI 提供" in system_prompt

    replay_id = engine.create_replay_session(session_id, user_id="u1")
    assert not (
        engine.session_manager.blade_meta_dir(replay_id) / "session-solution"
    ).exists()


def test_engine_default_template_alias_uses_general_chat_solution(
    tmp_path: Path,
) -> None:
    engine, _workspace = _build_engine(tmp_path)

    session_id = engine.create_session(
        "legacy default",
        user_id="u1",
        template_id=TemplateId.DEFAULT,
    )

    info = engine.get_session(session_id)
    assert info is not None
    assert info.solution_id == "general_chat"
    assert info.biz_role_id == "default"
    assert info.template_id is None


def test_session_index_create_primary_skill_uses_general_chat_solution(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    index = SessionIndex(workspace)

    created = index.create("primary-session", "intent", primary_skill_id="demo/skill")

    assert created.solution_id == "general_chat"
    assert created.biz_role_id == "default"
    assert created.template_id is None
    assert created.primary_skill_id == "demo/skill"


def test_engine_set_bound_skill_writes_snapshot_and_updates_intent(
    tmp_path: Path,
) -> None:
    engine, workspace = _build_engine(tmp_path)

    session_id = engine.create_session("placeholder", user_id="u1")
    assert engine.set_bound_skill(session_id, "demo/skill") is True

    info = engine.get_session(session_id)
    assert info.bound_skill_id == "demo/skill"
    assert info.intent == "demo/skill"  # display_name or skill_id

    snapshot_path = workspace / session_id / ".blade" / "primary-skill.json"
    assert snapshot_path.is_file()
    import json as _json

    snapshot = _json.loads(snapshot_path.read_text(encoding="utf-8"))
    assert snapshot["skill_id"] == "demo/skill"
    assert [stage["id"] for stage in snapshot["stages"]] == ["planning"]


def test_engine_set_bound_skill_stores_canonical_id(tmp_path: Path) -> None:
    """bound_skill_id 必须写入 SkillRegistry 解析后的 canonical skill id。"""
    engine, _workspace = _build_engine(tmp_path)
    session_id = engine.create_session("placeholder", user_id="u1")

    assert engine.set_bound_skill(session_id, "demo/skill") is True
    info = engine.get_session(session_id)
    assert info.bound_skill_id == "demo/skill", (
        f"DB 里必须是 canonical 'demo/skill'，实际 {info.bound_skill_id!r}"
    )


def test_engine_set_bound_skill_is_idempotent(tmp_path: Path) -> None:
    engine, _workspace = _build_engine(tmp_path)

    session_id = engine.create_session("placeholder", user_id="u1")
    assert engine.set_bound_skill(session_id, "demo/skill") is True

    # 二次调：已绑定分支返回 False，不覆盖 intent 和 bound_skill_id
    # 即便传入一个不存在的 skill_id，也会在"已绑定"分支先返回而不触发 skill 查找
    assert engine.set_bound_skill(session_id, "does/not-exist") is False

    info = engine.get_session(session_id)
    assert info.bound_skill_id == "demo/skill"
    assert info.intent == "demo/skill"


def test_engine_set_bound_skill_raises_for_unknown_skill(tmp_path: Path) -> None:
    import pytest

    engine, _workspace = _build_engine(tmp_path)
    session_id = engine.create_session("placeholder", user_id="u1")
    with pytest.raises(ValueError, match="not found"):
        engine.set_bound_skill(session_id, "does/not-exist")


def test_engine_set_bound_skill_rolls_back_db_when_snapshot_write_fails(
    tmp_path: Path,
) -> None:
    """Winner 场景：DB 原子 UPDATE 成功后，若 primary-skill.json 落盘失败，
    DB 应该原子回滚（bound_skill_id 归 NULL、intent 恢复）；否则 ship-attack
    页面会读不到 snapshot 骨架但 DB 又显示已绑定，陷入半完成状态。
    """
    import pytest

    engine, workspace = _build_engine(tmp_path)
    session_id = engine.create_session("placeholder", user_id="u1")

    # 让 write_primary_skill_snapshot 抛错，模拟磁盘故障
    def _write_fail(*_args, **_kwargs) -> None:
        raise OSError("disk full")

    engine._session_manager.write_primary_skill_snapshot = _write_fail  # type: ignore[method-assign]

    with pytest.raises(OSError, match="disk full"):
        engine.set_bound_skill(session_id, "demo/skill")

    # 关键断言：DB 没有残留"已绑定"，intent 回到原值，primary-skill.json 也不存在
    info = engine.get_session(session_id)
    assert info.bound_skill_id is None
    assert info.intent == "placeholder"
    snapshot_path = workspace / session_id / ".blade" / "primary-skill.json"
    assert not snapshot_path.exists()


def test_engine_resync_session_skills_does_not_touch_bound_skill_id(
    tmp_path: Path,
) -> None:
    """v2 PR8：skill resync 不应修改 bound_skill_id。
    即便 resync 会重写 skill_root 目录，SessionIndex 里记录的绑定关系必须保持不变。
    """
    engine, _workspace = _build_engine(tmp_path)
    session_id = engine.create_session("placeholder", user_id="u1")

    # 先绑定一次
    assert engine.set_bound_skill(session_id, "demo/skill") is True
    before = engine.get_session(session_id)
    assert before.bound_skill_id == "demo/skill"
    assert before.intent == "demo/skill"

    result = engine.resync_session_skills(session_id)
    assert result["copied"] >= 0
    assert result["removed"] >= 0
    assert result["preserved"] >= 0

    # 同时验证：绑定状态确实未变（防御性检查 SessionInfo 完整性）
    after = engine.get_session(session_id)
    assert after.bound_skill_id == before.bound_skill_id
    assert after.intent == before.intent


def test_engine_resync_uses_session_skill_mutation_boundary(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = _make_engine(tmp_path)
    session_id = engine.create_session("resync", user_id="user-1")
    calls: list[str] = []
    real_mutation = engine.run_session_skill_mutation

    def observed_mutation(observed_session_id, mutation, **kwargs):  # noqa: ANN001
        calls.append(observed_session_id)
        return real_mutation(observed_session_id, mutation, **kwargs)

    monkeypatch.setattr(engine, "run_session_skill_mutation", observed_mutation)

    engine.resync_session_skills(session_id)

    assert calls == [session_id]


def test_engine_set_bound_skill_loser_does_not_delete_winner_snapshot(
    tmp_path: Path,
) -> None:
    """并发竞态：本调用 info 读到 None 但 UPDATE 阶段被对手抢先（WHERE 不命中）。
    这种情况下本调用不得触碰 primary-skill.json 最终路径——否则会删掉赢方的落盘。
    """
    engine, workspace = _build_engine(tmp_path)

    # 场景准备：为同一 session 手动模拟"本调用已经过 info 检查（看到 None），
    # 然后在 bind_skill_once 调用的瞬间被另一个并发 winner 先占上"。
    session_id = engine.create_session("placeholder", user_id="u1")
    snapshot_path = workspace / session_id / ".blade" / "primary-skill.json"
    assert not snapshot_path.exists()

    # monkey-patch bind_skill_once：模拟 UPDATE 恰好被对手抢先的情况
    # （WHERE bound_skill_id IS NULL 未命中），返回 False。
    # 同时在调用后主动写一份"赢方 snapshot"到最终路径，模拟 winner 已落盘。
    import json as _json

    original = engine._session_manager.index.bind_skill_once
    winner_snapshot_written = {"written": False}

    def _racey_bind_skill_once(session_id: str, skill_id: str, intent: str) -> bool:
        # 模拟 winner 先写了 DB 和文件（在本 loser 尚未落盘之前）
        # 这里我们直接改 DB 让 "WHERE bound_skill_id IS NULL" 条件不再成立
        raw = sqlite3.connect(str(engine._session_manager.index._db_path))
        raw.execute(
            "UPDATE sessions SET bound_skill_id=?, intent=? WHERE id=?",
            ("winner/skill", "winner display", session_id),
        )
        raw.commit()
        raw.close()
        # 模拟 winner 落盘的文件（代表赢方的真实 snapshot）
        snapshot_path.parent.mkdir(parents=True, exist_ok=True)
        snapshot_path.write_text(
            _json.dumps({"skill_id": "winner/skill", "version": 1}),
            encoding="utf-8",
        )
        winner_snapshot_written["written"] = True
        # 现在调用真实 bind_skill_once：WHERE 不命中，返回 False
        return original(session_id=session_id, skill_id=skill_id, intent=intent)

    engine._session_manager.index.bind_skill_once = _racey_bind_skill_once  # type: ignore[method-assign]

    # loser 调用：此时 UPDATE 不命中，应直接返回 False 且不得删除或覆盖 winner 的 snapshot
    result = engine.set_bound_skill(session_id, "demo/skill")

    assert result is False
    assert winner_snapshot_written["written"] is True
    # 关键断言：winner 的 snapshot 文件仍然存在，内容未被 loser 干扰
    assert snapshot_path.exists(), "loser 不应该删除 winner 的 snapshot 文件"
    payload = _json.loads(snapshot_path.read_text(encoding="utf-8"))
    assert payload["skill_id"] == "winner/skill"
    # DB 里的绑定仍然是 winner 的
    info = engine.get_session(session_id)
    assert info.bound_skill_id == "winner/skill"


# ---------------------------------------------------------------------------
# PR3 · Engine.get_tasks：历史回放 Task 数组
# ---------------------------------------------------------------------------


def test_engine_get_tasks_returns_empty_when_no_plan_status_in_history(
    tmp_path: Path,
) -> None:
    """历史回放 Task 数组：新建 session 的 history 里没有 plan_status 事件 → 返回 []。

    这条保证 REST 端点 `GET /api/sessions/:id/tasks` 在未进入 planning 的 session
    上返回空，前端中间栏空骨架，满足 requirements R2.10 的"流式/历史一致性"。
    """
    engine, _workspace = _build_engine(tmp_path)
    session_id = engine.create_session("intent", user_id="u1")
    assert engine.get_tasks(session_id) == []


def test_engine_get_tasks_flattens_plan_yaml_from_history(tmp_path: Path) -> None:
    """已有 plan_status 事件的 session：get_tasks 把 plan_yaml 展平为 Task 数组。"""
    engine, _workspace = _build_engine(tmp_path)
    session_id = engine.create_session("intent", user_id="u1")

    # 模拟 planning 结束后 finalize_planning 写入的 plan_status 事件
    history = engine.session_manager.history_store(session_id)
    plan_yaml = (
        "title: demo\n"
        "objective: ship it\n"
        "steps:\n"
        '  - id: "1"\n'
        "    label: first\n"
        "    status: running\n"
        "    children:\n"
        '      - id: "1.1"\n'
        "        label: sub a\n"
        "        status: pending\n"
        '  - id: "2"\n'
        "    label: second\n"
        "    status: done\n"
    )
    history.append(
        {
            "kind": "plan_status",
            "loop_name": "root",
            "data": {"plan_yaml": plan_yaml, "statuses": {}},
        }
    )

    tasks = engine.get_tasks(session_id)
    # DFS 展平：[1, 1.1, 2]
    assert [t["number"] for t in tasks] == ["1", "1.1", "2"]
    # running → in_progress 状态映射
    assert tasks[0]["status"] == "in_progress"
    assert tasks[1]["status"] == "pending"
    assert tasks[2]["status"] == "done"
    # 每条 task 都带 goal（来自 step.label）
    assert tasks[0]["goal"] == "first"
    assert tasks[2]["goal"] == "second"


# ---------------------------------------------------------------------------
# PR3 · _session_to_dict 暴露 bound_skill_id
# ---------------------------------------------------------------------------


def test_session_to_dict_includes_bound_skill_id_field(tmp_path: Path) -> None:
    """API 序列化包含 bound_skill_id，默认 None；set_bound_skill 后反映新值。

    绕开 FastAPI / UserDB 栈，直接测 `_session_to_dict`——REST 层只做 dict
    透传，序列化这一环是关键改动点。
    """
    from blade_agent.server.routes.sessions import _session_to_dict
    from blade_agent.host.sessions import TemplateId

    engine, _workspace = _build_engine(tmp_path)
    session_id = engine.create_session(
        "intent",
        user_id="u1",
        template_id=TemplateId.SHIP_ATTACK,
    )

    info = engine.get_session(session_id)
    payload = _session_to_dict(info, viewer_user_id="u1")
    assert "bound_skill_id" in payload
    assert payload["bound_skill_id"] is None

    # 绑定后再 dump
    assert engine.set_bound_skill(session_id, "demo/skill") is True
    info2 = engine.get_session(session_id)
    payload2 = _session_to_dict(info2, viewer_user_id="u1")
    assert payload2["bound_skill_id"] == "demo/skill"


@pytest.fixture(autouse=True)
def _bind_test_history_writer(monkeypatch):
    from tests._helpers.history import bind_offline_history
    initialize = SessionManager.__init__
    def initialize_with_writer(self, *args, **kwargs):
        initialize(self, *args, **kwargs)
        # Share the explicit unit owner: CAS failure never purges files, and
        # its real ORM/files callback remains inside the local history guard.
        stub = Engine.__new__(Engine)
        stub._session_manager = self
        bind_offline_history(self, maintenance_owner=stub)
    monkeypatch.setattr(SessionManager, "__init__", initialize_with_writer)
