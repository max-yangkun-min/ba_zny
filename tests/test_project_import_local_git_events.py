from __future__ import annotations

import tarfile
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from blade_agent.host.solutions import (
    BuiltinSolutionRef,
    CreateFromSessionSnapshot,
    HubSolutionRef,
    SessionSolutionIdentity,
    SolutionNotFound,
)
from blade_agent.server.routes._project_import_export import (
    _add_json_to_tar,
    _filter_importable_task_events,
    _import_from_tar,
    _load_project_session_solution_input,
    _restored_session_solution_id,
    _validate_archived_session_snapshots,
)


def test_import_drops_events_backed_by_unavailable_local_git_objects() -> None:
    events = [
        {"task_id": 7, "kind": "change_revision", "payload_json": "{}"},
        {"task_id": 7, "kind": "merge_requested", "payload_json": "{}"},
        {"task_id": 7, "kind": "review_comment", "description": "保留评论"},
        {"task_id": 8, "kind": "change_closed", "payload_json": "{}"},
    ]

    retained, affected_tasks, dropped = _filter_importable_task_events(events)

    assert retained == [events[2]]
    assert affected_tasks == {7, 8}
    assert dropped == 3


def test_project_import_uses_archived_hub_solution_snapshot(tmp_path: Path) -> None:
    archive_path = tmp_path / "project.tar.gz"
    with tarfile.open(archive_path, "w:gz") as tf:
        _add_json_to_tar(
            tf,
            {
                "version": 1,
                "project": {"name": "导入项目", "description": ""},
                "include_sessions": True,
            },
            "export/manifest.json",
        )
        _add_json_to_tar(
            tf,
            [
                {
                    "id": 11,
                    "agent_key": "reviewer",
                    "alias": "审查员",
                    "solution_id": "product-dev",
                    "biz_role_id": "frontend",
                }
            ],
            "export/agent_configs.json",
        )
        _add_json_to_tar(
            tf,
            [
                {
                    "session_id": "old-session",
                    "solution_id": "product-dev",
                    "biz_role_id": "frontend",
                    "label": "归档会话",
                }
            ],
            "export/board_sessions.json",
        )
        _add_json_to_tar(
            tf,
            [
                {
                    "id": 12,
                    "title": "审查任务",
                    "status": "not_started",
                    "agent_config_id": 11,
                    "solution_id": "product-dev",
                    "biz_role_id": "frontend",
                }
            ],
            "export/tasks.json",
        )
        _add_json_to_tar(tf, [], "export/task_events.json")
        _add_json_to_tar(
            tf,
            {
                "solution_id": "product-dev",
                "solution_registry_id": "org-a/product-dev",
            },
            "export/sessions/old-session/.blade/session-setup.json",
        )
        _add_tar_bytes(
            tf,
            b"id: product-dev\n",
            "export/sessions/old-session/.blade/session-solution/solution.yaml",
        )
        _add_tar_bytes(
            tf,
            b"archived-version",
            "export/sessions/old-session/.blade/session-solution/version.txt",
        )
        _add_tar_bytes(
            tf,
            b"[]",
            "export/sessions/old-session/.blade/session-skills/.sources.json",
        )

    archived_solution = SimpleNamespace(
        id="org-a/product-dev",
        ref=HubSolutionRef(org="org-a", name="product-dev"),
        imported_skills=(),
        role=lambda _role_id: SimpleNamespace(
            setup_dir=tmp_path / "archived-role",
            private_skills_enabled=False,
            local_skills=(),
            imported_skills=(),
        ),
    )

    class _SessionManager:
        def session_root(self, session_id: str) -> Path:
            return tmp_path / "sessions" / session_id

        def clear_standalone_workspace_path(self, session_id: str) -> None:
            assert session_id == "new-session"

    class _Engine:
        session_manager = _SessionManager()

        def __init__(self) -> None:
            self.loaded_snapshot: tuple[str, str, str] | None = None
            self.create_kwargs: dict[str, object] | None = None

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
            assert (solution_input.skill_snapshot_root / ".sources.json").read_text(
                encoding="utf-8"
            ) == "[]"
            snapshot_dir = (
                tmp_path
                / "sessions"
                / "new-session"
                / ".blade"
                / "session-solution"
            )
            snapshot_dir.mkdir(parents=True)
            (snapshot_dir / "solution.yaml").write_text(
                'id: "org-a/product-dev"\n',
                encoding="utf-8",
            )
            setup_path = snapshot_dir.parent / "session-setup.json"
            setup_path.write_text(
                '{"solution_ref":{"source":"hub","org":"org-a",'
                '"name":"product-dev"}}',
                encoding="utf-8",
            )
            return "new-session"

    class _Store:
        def __init__(self) -> None:
            self.session_kwargs: dict[str, object] | None = None
            self.config_kwargs: dict[str, object] | None = None
            self.task_kwargs: dict[str, object] | None = None

        def create(self, **kwargs):
            return SimpleNamespace(id=7)

        def add_session(self, **kwargs) -> None:
            self.session_kwargs = kwargs

        def add_agent_config(self, **kwargs):
            self.config_kwargs = kwargs
            return SimpleNamespace(id=21)

        def create_task(self, **kwargs):
            self.task_kwargs = kwargs
            return SimpleNamespace(id=22)

    engine = _Engine()
    store = _Store()
    with tarfile.open(archive_path, "r:gz") as tf:
        result = _import_from_tar(
            engine,
            store,
            tf,
            "/root/imported",
            "user-1",
            lambda _user_id: tmp_path / "users" / "user-1",
        )

    assert result["session_count"] == 1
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
    assert engine.create_kwargs["defer_solution_init"] is True
    imported_blade_dir = tmp_path / "sessions" / "new-session" / ".blade"
    assert "org-a/product-dev" in (
        imported_blade_dir / "session-solution" / "solution.yaml"
    ).read_text(encoding="utf-8")
    assert '"source":"hub"' in (
        imported_blade_dir / "session-setup.json"
    ).read_text(encoding="utf-8")
    assert store.session_kwargs is not None
    assert store.session_kwargs["session_id"] == "new-session"
    assert store.session_kwargs["solution_id"] == "org-a/product-dev"
    assert store.config_kwargs is not None
    assert store.config_kwargs["solution_id"] == "org-a/product-dev"
    assert store.task_kwargs is not None
    assert store.task_kwargs["solution_id"] == "org-a/product-dev"
    assert store.task_kwargs["agent_config_id"] == 21


def test_project_session_link_preserves_snapshot_only_manifest_id() -> None:
    archived_input = SimpleNamespace(
        solution_identity=SessionSolutionIdentity.from_snapshot("private-draft")
    )
    assert (
        _restored_session_solution_id(
            archived_input,
            "private-draft",
            {},
        )
        == "private-draft"
    )


def test_project_import_restores_builtin_skill_snapshot(tmp_path: Path) -> None:
    archive_path = tmp_path / "builtin-project.tar.gz"
    with tarfile.open(archive_path, "w:gz") as tf:
        _add_tar_bytes(
            tf,
            b"archived builtin skill",
            "export/sessions/old-session/.blade/session-skills/frozen/SKILL.md",
        )

    builtin_ref = BuiltinSolutionRef(name="general_chat")
    builtin_solution = SimpleNamespace(id="general_chat", ref=builtin_ref)
    engine = SimpleNamespace(
        solution_registry=SimpleNamespace(get=lambda _solution_id: builtin_solution)
    )

    with tarfile.open(archive_path, "r:gz") as tf:
        solution_input = _load_project_session_solution_input(
            engine,
            tf,
            "export/sessions/old-session/",
            "general_chat",
            tmp_path / "extracted",
        )

    assert isinstance(solution_input, CreateFromSessionSnapshot)
    assert solution_input.solution is builtin_solution
    assert solution_input.solution_identity.source_ref == builtin_ref
    assert (
        solution_input.skill_snapshot_root / "frozen" / "SKILL.md"
    ).read_text(encoding="utf-8") == "archived builtin skill"


def test_project_import_preflight_upgrades_builtin_skill_snapshot(
    tmp_path: Path,
) -> None:
    archive_path = tmp_path / "builtin-project.tar.gz"
    with tarfile.open(archive_path, "w:gz") as tf:
        _add_tar_bytes(
            tf,
            b"archived builtin skill",
            "export/sessions/old-session/.blade/session-skills/frozen/SKILL.md",
        )

    builtin_ref = BuiltinSolutionRef(name="general_chat")
    role = SimpleNamespace(
        setup_dir=tmp_path,
        private_skills_enabled=False,
        local_skills=(),
        imported_skills=(),
    )
    builtin_solution = SimpleNamespace(
        id="general_chat",
        ref=builtin_ref,
        imported_skills=(),
        role=lambda _biz_role_id: role,
    )

    class _Engine:
        def __init__(self) -> None:
            self.solution_registry = SimpleNamespace(
                get=lambda _solution_id: builtin_solution
            )
            self.upgraded = False

        def upgrade_builtin_solution_skill_snapshot(self, **_kwargs) -> None:
            self.upgraded = True

    engine = _Engine()
    with tarfile.open(archive_path, "r:gz") as tf:
        _validate_archived_session_snapshots(
            engine,
            tf,
            "export/",
            [{"session_id": "old-session", "solution_id": "general_chat"}],
            {"old-session"},
        )

    assert engine.upgraded is True


def test_project_import_without_sessions_skips_snapshot_validation(
    tmp_path: Path,
) -> None:
    archive_path = tmp_path / "sessionless-project.tar.gz"
    with tarfile.open(archive_path, "w:gz") as tf:
        _add_json_to_tar(
            tf,
            {
                "version": 1,
                "project": {"name": "仅项目文件"},
                "include_sessions": False,
            },
            "export/manifest.json",
        )
        _add_json_to_tar(tf, [], "export/agent_configs.json")
        _add_json_to_tar(
            tf,
            [{"session_id": "not-exported", "solution_id": "org-a/product-dev"}],
            "export/board_sessions.json",
        )
        _add_json_to_tar(tf, [], "export/tasks.json")
        _add_json_to_tar(tf, [], "export/task_events.json")

    class _Store:
        def create(self, **_kwargs):
            return SimpleNamespace(id=7)

    with tarfile.open(archive_path, "r:gz") as tf:
        result = _import_from_tar(
            object(),
            _Store(),
            tf,
            "/root/imported",
            "user-1",
            lambda _user_id: tmp_path / "users" / "user-1",
        )

    assert result["session_count"] == 0


def test_project_import_validates_snapshot_before_creating_project(
    tmp_path: Path,
) -> None:
    archive_path = tmp_path / "damaged-project.tar.gz"
    with tarfile.open(archive_path, "w:gz") as tf:
        _add_json_to_tar(
            tf,
            {"version": 1, "project": {"name": "损坏项目"}, "include_sessions": True},
            "export/manifest.json",
        )
        _add_json_to_tar(tf, [], "export/agent_configs.json")
        _add_json_to_tar(
            tf,
            [{"session_id": "damaged", "solution_id": "private-draft"}],
            "export/board_sessions.json",
        )
        _add_json_to_tar(tf, [], "export/tasks.json")
        _add_json_to_tar(tf, [], "export/task_events.json")
        _add_tar_bytes(
            tf,
            b"not valid yaml: [",
            "export/sessions/damaged/.blade/session-solution/solution.yaml",
        )
        _add_tar_bytes(
            tf,
            b"[]",
            "export/sessions/damaged/.blade/session-skills/.sources.json",
        )

    class _Engine:
        def load_solution_snapshot(self, *_args, **_kwargs):
            raise SolutionNotFound("invalid solution.yaml")

    class _Store:
        created = False

        def create(self, **_kwargs):
            self.created = True
            return SimpleNamespace(id=7)

    store = _Store()
    with tarfile.open(archive_path, "r:gz") as tf:
        with pytest.raises(HTTPException, match="运行快照无效"):
            _import_from_tar(
                _Engine(),
                store,
                tf,
                "/root/imported",
                "user-1",
                lambda _user_id: tmp_path / "users" / "user-1",
            )

    assert store.created is False


@pytest.mark.parametrize("source_file", ["agent_configs.json", "tasks.json"])
def test_project_import_rejects_unusable_solution_before_creating_project(
    tmp_path: Path,
    source_file: str,
) -> None:
    archive_path = tmp_path / "invalid-project.tar.gz"
    invalid_record = {"solution_id": "unpublished-solution"}
    with tarfile.open(archive_path, "w:gz") as tf:
        _add_json_to_tar(
            tf,
            {"version": 1, "project": {"name": "不应创建"}},
            "export/manifest.json",
        )
        _add_json_to_tar(
            tf,
            [invalid_record] if source_file == "agent_configs.json" else [],
            "export/agent_configs.json",
        )
        _add_json_to_tar(tf, [], "export/board_sessions.json")
        _add_json_to_tar(
            tf,
            [invalid_record] if source_file == "tasks.json" else [],
            "export/tasks.json",
        )
        _add_json_to_tar(tf, [], "export/task_events.json")

    class _Store:
        def create(self, **_kwargs):
            pytest.fail("invalid archive created a project")

    with tarfile.open(archive_path, "r:gz") as tf, pytest.raises(
        HTTPException
    ) as exc_info:
        _import_from_tar(
            SimpleNamespace(),
            _Store(),
            tf,
            "/root/imported",
            "user-1",
            lambda _user_id: pytest.fail("invalid archive resolved a workspace"),
        )

    assert exc_info.value.status_code == 400
    assert source_file in str(exc_info.value.detail)
    assert "组织/名称" in str(exc_info.value.detail)


def _add_tar_bytes(tf: tarfile.TarFile, data: bytes, name: str) -> None:
    info = tarfile.TarInfo(name)
    info.size = len(data)
    tf.addfile(info, BytesIO(data))
