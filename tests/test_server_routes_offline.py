from __future__ import annotations

import io
import os
import shutil
import zipfile
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi import BackgroundTasks, HTTPException
from fastapi.testclient import TestClient

from blade_agent.host.instructions.discovery import discover_instruction_files
from blade_agent.host.instructions.reader import (
    LocalInstructionFileSystem,
    read_instruction_files,
)
from blade_agent.host.instructions.types import InstructionDiscoveryConfig
from blade_agent.server import deps
from blade_agent.server.routes import registry, skill_data
from blade_agent.server.routes.skill_data import (
    _build_skill_zip,
    _sync_skill_data_to_test_session,
    _validate_publishable_skill_metadata,
)


def test_skill_zip_publish_builder_accepts_pre_1980_mtime(tmp_path: Path) -> None:
    skill_data = tmp_path / "skill_data"
    skill_data.mkdir()
    item = skill_data / "SKILL.md"
    item.write_text("content", encoding="utf-8")
    os.utime(item, (1, 1))
    with zipfile.ZipFile(io.BytesIO(_build_skill_zip(skill_data))) as archive:
        assert archive.read("SKILL.md") == b"content"


def _build_client() -> TestClient:
    app = FastAPI()
    app.include_router(registry.router)
    app.include_router(skill_data.router)
    app.dependency_overrides[deps.get_current_user_id] = lambda: "user-1"
    app.dependency_overrides[deps.get_current_auth] = lambda: SimpleNamespace(
        user_id="user-1",
        username="tester",
        avatar_url=None,
        auth_type="local",
        token="",
        claims={},
    )
    return TestClient(app)


def test_registry_and_skill_data_routes_return_503_when_registry_disabled(monkeypatch) -> None:
    monkeypatch.setenv("BLADE_SERVICE_HUB_URL", "")

    with _build_client() as client:
        registry_response = client.get("/api/registry/resources")
        add_resource_response = client.post(
            "/api/sessions/session-1/skill-add-resource",
            json={
                "id": "resource-1",
                "name": "demo resource",
                "type": "tools",
                "subtype": "http",
                "config": {},
            },
        )
        publish_response = client.post(
            "/api/sessions/session-1/skill-publish",
            json={"org": "default", "version": "1.0.0"},
        )

    assert registry_response.status_code == 503
    assert registry_response.json() == {"detail": "skill registry disabled"}
    assert add_resource_response.status_code == 503
    assert add_resource_response.json() == {"detail": "skill registry disabled"}
    assert publish_response.status_code == 503
    assert publish_response.json() == {"detail": "skill registry disabled"}


def test_publish_validation_rejects_default_skill_template() -> None:
    content = (
        "---\n"
        "name: skill_data\n"
        'description: "待完善"\n'
        "---\n\n"
        "## 何时使用\n\n"
        "（待完善）\n\n"
        "## 执行流程\n\n"
        "```mermaid\n"
        "flowchart TD\n"
        "    A[开始] --> B[待完善]\n"
        "    B --> C[结束]\n"
        "```\n"
    )

    try:
        _validate_publishable_skill_metadata(
            {"_parsed_name": "skill_data", "description": "待完善"},
            content,
        )
    except Exception as exc:
        assert getattr(exc, "status_code", None) == 400
        assert "默认占位模板" in str(getattr(exc, "detail", ""))
    else:
        raise AssertionError("default skill template should not be publishable")


def test_publish_validation_accepts_real_skill_content() -> None:
    content = (
        "---\n"
        "name: 发票核对\n"
        'description: "当用户需要核对发票信息和报销材料是否一致时使用"\n'
        "---\n\n"
        "## 何时使用\n\n"
        "用户需要核对发票、报销单和附件时使用。\n\n"
        "## 执行流程\n\n"
        "```mermaid\n"
        "flowchart TD\n"
        "    A[读取材料] --> B[核对金额]\n"
        "    B --> C[输出问题清单]\n"
        "```\n"
    )

    _validate_publishable_skill_metadata(
        {
            "_parsed_name": "发票核对",
            "description": "当用户需要核对发票信息和报销材料是否一致时使用",
        },
        content,
    )


def test_skill_zip_entry_clamps_pre_1980_mtime(tmp_path: Path) -> None:
    source = tmp_path / "SKILL.md"
    source.write_text("content", encoding="utf-8")
    # ZIP's DOS timestamp cannot represent dates before 1980.
    os.utime(source, (0, 0))

    archive = io.BytesIO()
    with zipfile.ZipFile(
        archive, "w", zipfile.ZIP_DEFLATED, strict_timestamps=False
    ) as zip_file:
        zip_file.write(source, "SKILL.md")

    with zipfile.ZipFile(io.BytesIO(archive.getvalue())) as zip_file:
        info = zip_file.getinfo("SKILL.md")
        assert info.date_time >= (1980, 1, 1, 0, 0, 0)
        assert zip_file.read("SKILL.md") == b"content"


def test_resyncing_a_renamed_test_skill_removes_the_previous_copy(tmp_path: Path) -> None:
    source = tmp_path / "source" / "skill_data"
    source.mkdir(parents=True)
    (tmp_path / "test").mkdir()
    root = tmp_path / "runtime" / "skills"
    (root / "builtin-x").mkdir(parents=True)  # 与待测技能无关的技能原样保留
    md = "---\nname: {name}\ndescription: 演示\n---\n"

    def sync(name: str) -> str | None:
        (source / "SKILL.md").write_text(md.format(name=name), encoding="utf-8")
        return _sync_skill_data_to_test_session(
            source_sandbox=tmp_path / "source", test_sandbox=tmp_path / "test", skill_root=root,
        )

    assert sync("旧名") == "旧名"
    assert sync("新名") == "新名"
    assert not (root / "旧名").exists() and (root / "新名" / "SKILL.md").is_file()
    assert (root / "builtin-x").is_dir()


def test_sync_skill_data_to_test_session_writes_test_agents_md(tmp_path: Path) -> None:
    source_sandbox = tmp_path / "source"
    test_sandbox = tmp_path / "test"
    skill_data = source_sandbox / "skill_data"
    skill_data.mkdir(parents=True)
    test_sandbox.mkdir()
    (skill_data / "SKILL.md").write_text(
        (
            "---\n"
            "name: 发票核对\n"
            'description: "当用户需要核对发票信息和报销材料是否一致时使用"\n'
            "---\n\n"
            "## 何时使用\n\n"
            "用户需要核对发票、报销单和附件时使用。\n\n"
            "## 执行流程\n\n"
            "```mermaid\n"
            "flowchart TD\n"
            "    A[读取材料] --> B[核对金额]\n"
            "    B --> C[输出问题清单]\n"
            "```\n"
        ),
        encoding="utf-8",
    )

    skill_id = _sync_skill_data_to_test_session(
        source_sandbox=source_sandbox,
        test_sandbox=test_sandbox,
        skill_root=tmp_path / "runtime" / "skills",
    )

    assert skill_id == "发票核对"
    assert (tmp_path / "runtime" / "skills" / "发票核对" / "SKILL.md").is_file()
    agents_path = test_sandbox / "AGENTS.md"
    agents_md = agents_path.read_text(encoding="utf-8")
    assert "当前会话用于测试技能 `发票核对`" in agents_md
    assert "`<available_skills>` 中 `发票核对` 对应 path" in agents_md

    file_system = LocalInstructionFileSystem()
    discovered = discover_instruction_files(
        InstructionDiscoveryConfig(
            host_file_system=file_system,
            workspace_file_system=file_system,
            workspace_root=test_sandbox,
            workspace_cwd=test_sandbox,
            workspace_visible_root="/root/智能助手工作空间/test",
        )
    )
    assert [candidate.discovered_path for candidate in discovered.candidates] == [
        agents_path
    ]
    read = read_instruction_files(discovered.candidates)
    assert len(read.documents) == 1
    assert read.documents[0].content == agents_md.strip()


class _SkillTestEngine:
    def __init__(self, root: Path) -> None:
        self.root = root
        self.sessions = {"source": SimpleNamespace(user_id="user-1")}
        self.deleted: list[str] = []
        self.reset: list[str] = []
        # 技能根在会话运行时目录,不在工作区(与真 SessionManager 一致)
        self.session_manager = SimpleNamespace(
            sandbox_skill_root=lambda session_id: root / "runtime" / session_id / "skills"
        )
        self.invalidated: list[Path] = []
        self.skill_registry = SimpleNamespace(invalidate_session_skills=self.invalidated.append)

    def get_session(self, session_id: str):
        return self.sessions.get(session_id)

    def get_session_sandbox(self, session_id: str) -> Path:
        path = self.root / session_id
        path.mkdir(parents=True, exist_ok=True)
        return path

    def create_session(self, _intent: str, *, user_id: str) -> str:
        self.sessions["test"] = SimpleNamespace(user_id=user_id)
        self.get_session_sandbox("test")
        return "test"

    def delete_session(self, session_id: str) -> bool:
        self.deleted.append(session_id)
        self.sessions.pop(session_id, None)
        return True

    def reset_skill_test(self, session_id: str) -> bool:
        self.reset.append(session_id)
        skills = self.session_manager.sandbox_skill_root(session_id)
        if skills.exists():
            shutil.rmtree(skills)
        skills.mkdir(parents=True)
        return True


def test_create_skill_test_session_is_atomic(tmp_path: Path, monkeypatch) -> None:
    engine = _SkillTestEngine(tmp_path)
    source_skill = engine.get_session_sandbox("source") / "skill_data"
    source_skill.mkdir()
    (source_skill / "SKILL.md").write_text(
        '---\nname: 发票核对\ndescription: "核对发票"\n---\nbody\n',
        encoding="utf-8",
    )
    monkeypatch.setattr(skill_data, "get_engine", lambda: engine)

    background_tasks = BackgroundTasks()
    result = skill_data.create_skill_test_session(
        "source", {}, background_tasks, "user-1"
    )

    assert result == {"test_session_id": "test"}
    assert len(background_tasks.tasks) == 1
    assert (tmp_path / "runtime" / "test" / "skills" / "发票核对" / "SKILL.md").is_file()
    assert engine.invalidated == [tmp_path / "runtime" / "test" / "skills"]
    assert (tmp_path / "source" / ".agent" / "SKILL_TEST_SESSION_ID").read_text(
        encoding="utf-8"
    ) == "test"
    assert engine.deleted == []


def test_reset_skill_test_uses_the_single_sync_path(tmp_path: Path, monkeypatch) -> None:
    engine = _SkillTestEngine(tmp_path)
    engine.sessions["test"] = SimpleNamespace(user_id="user-1")
    source_skill = engine.get_session_sandbox("source") / "skill_data"
    source_skill.mkdir()
    (source_skill / "SKILL.md").write_text(
        '---\nname: 合同检查\ndescription: "检查合同"\n---\nbody\n',
        encoding="utf-8",
    )
    monkeypatch.setattr(skill_data, "get_engine", lambda: engine)

    result = skill_data.reset_skill_test(
        "test", {"source_session_id": "source"}, "user-1"
    )

    assert result == {"success": True}
    assert engine.reset == ["test"]
    assert (tmp_path / "runtime" / "test" / "skills" / "合同检查" / "SKILL.md").is_file()


def test_create_skill_test_session_removes_partial_session(
    tmp_path: Path, monkeypatch
) -> None:
    engine = _SkillTestEngine(tmp_path)
    source_skill = engine.get_session_sandbox("source") / "skill_data"
    source_skill.mkdir()
    (source_skill / "SKILL.md").write_text("broken", encoding="utf-8")
    monkeypatch.setattr(skill_data, "get_engine", lambda: engine)
    monkeypatch.setattr(
        skill_data,
        "_sync_skill_data_to_test_session",
        lambda **_kwargs: (_ for _ in ()).throw(RuntimeError("sync failed")),
    )

    with pytest.raises(HTTPException, match="Failed to create skill test session"):
        skill_data.create_skill_test_session(
            "source", {}, BackgroundTasks(), "user-1"
        )

    assert engine.deleted == ["test"]
