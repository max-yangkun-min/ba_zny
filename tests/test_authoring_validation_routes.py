from __future__ import annotations

from pathlib import Path
import shutil
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.host.skills import SkillRegistry
from blade_agent.host.solutions import SolutionRegistry
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.routes import authoring_validation


class _FakeEngine:
    def __init__(self, workspace: Path, *, owner: str = "user-1") -> None:
        self.workspace = workspace
        self.session = SimpleNamespace(id="session-1", user_id=owner)
        self.solution_registry = SolutionRegistry()
        self.skill_registry = SkillRegistry()

    def get_session(self, session_id: str):
        return self.session if session_id == self.session.id else None

    def get_session_sandbox(self, session_id: str) -> Path:
        assert session_id == self.session.id
        return self.workspace

def _client(workspace: Path, *, owner: str = "user-1") -> TestClient:
    engine = _FakeEngine(workspace, owner=owner)
    app = FastAPI()
    app.include_router(authoring_validation.router)
    app.dependency_overrides[authoring_validation.get_engine] = lambda: engine
    app.dependency_overrides[
        authoring_validation.get_current_auth
    ] = lambda: AuthenticatedUser(
        user_id="user-1",
        username="tester",
        avatar_url=None,
    )
    return TestClient(app)


def _write_skill(
    root: Path,
    *,
    with_mcp: str | None = None,
    workflow_title: str = "执行流程",
) -> None:
    root.mkdir(parents=True)
    (root / "SKILL.md").write_text(
        (
            "---\n"
            "name: invoice-check\n"
            'description: "核对发票与报销材料时使用"\n'
            "---\n\n"
            "## 何时使用\n\n用户需要核对发票时。\n\n"
            f"## {workflow_title}\n\n"
            "```mermaid\nflowchart TD\nA[读取材料] --> B[输出差异]\n```\n"
        ),
        encoding="utf-8",
    )
    if with_mcp is not None:
        (root / "mcp.json").write_text(with_mcp, encoding="utf-8")


def _write_solution(root: Path) -> None:
    role = root / "roles" / "default"
    role.mkdir(parents=True)
    (root / "solution.yaml").write_text(
        (
            "id: invoice-workbench\n"
            "name: 发票工作台\n"
            "manifest_version: 3\n"
            "version: 0.1.0\n"
            "description: 核对发票与报销材料\n"
            "layout_type: default\n"
            "roles:\n"
            "  - default\n"
        ),
        encoding="utf-8",
    )
    (role / "role.yaml").write_text(
        (
            "id: default\n"
            "name: 发票专员\n"
            "version: 0.1.0\n"
            "local_skills:\n"
            "  - invoice-check\n"
        ),
        encoding="utf-8",
    )
    (role / "AGENTS.md.j2").write_text("你是发票专员。", encoding="utf-8")
    _write_skill(
        root / "skills" / "invoice-check",
        workflow_title="工作流程",
    )


def test_skill_validate_reads_session_workspace(tmp_path: Path) -> None:
    _write_skill(tmp_path / "skill_data")

    with _client(tmp_path) as client:
        response = client.post(
            "/api/sessions/session-1/skill-validate",
            json={"path": "skill_data"},
        )

    assert response.status_code == 200
    assert response.json() == {
        "valid": True,
        "artifact_type": "skill",
        "name": "invoice-check",
        "path": "skill_data",
    }


def test_skill_validate_reuses_mcp_runtime_parser(tmp_path: Path) -> None:
    _write_skill(
        tmp_path / "skill_data",
        with_mcp='{"command":"python3","args":"server.py"}',
    )

    with _client(tmp_path) as client:
        response = client.post(
            "/api/sessions/session-1/skill-validate",
            json={"path": "skill_data"},
        )

    assert response.status_code == 422
    assert "args must be a string array" in response.json()["detail"]


def test_solution_validate_uses_strict_solution_loader(tmp_path: Path) -> None:
    _write_solution(tmp_path / "solution_name")

    with _client(tmp_path) as client:
        response = client.post(
            "/api/sessions/session-1/solution-validate",
            json={"path": "solution_name"},
        )

    assert response.status_code == 200
    assert response.json() == {
        "valid": True,
        "artifact_type": "solution",
        "name": "invoice-workbench",
        "path": "solution_name",
        "role_count": 1,
        "skill_count": 1,
    }


def test_solution_validate_rejects_invalid_role_manifest(tmp_path: Path) -> None:
    solution = tmp_path / "solution_name"
    _write_solution(solution)
    (solution / "roles" / "default" / "role.yaml").write_text(
        "id: default\nname: 发票专员\n",
        encoding="utf-8",
    )

    with _client(tmp_path) as client:
        response = client.post(
            "/api/sessions/session-1/solution-validate",
            json={"path": "solution_name"},
        )

    assert response.status_code == 422
    assert "missing required field(s): version" in response.json()["detail"]


def test_solution_validate_checks_local_skill_workflow_contract(tmp_path: Path) -> None:
    solution = tmp_path / "solution_name"
    _write_solution(solution)
    (solution / "skills" / "invoice-check" / "SKILL.md").write_text(
        (
            "---\n"
            "name: invoice-check\n"
            "description: 核对发票\n"
            "---\n\n"
            "## 何时使用\n\n用户需要核对发票时。\n"
        ),
        encoding="utf-8",
    )

    with _client(tmp_path) as client:
        response = client.post(
            "/api/sessions/session-1/solution-validate",
            json={"path": "solution_name"},
        )

    assert response.status_code == 422
    assert "缺少必选章节：## 工作流程" in response.json()["detail"]


def test_solution_validate_checks_imported_skill_references(tmp_path: Path) -> None:
    solution = tmp_path / "solution_name"
    _write_solution(solution)
    manifest = solution / "solution.yaml"
    manifest.write_text(
        manifest.read_text(encoding="utf-8")
        + "imported_skills:\n  - org/missing\n",
        encoding="utf-8",
    )

    with _client(tmp_path) as client:
        response = client.post(
            "/api/sessions/session-1/solution-validate",
            json={"path": "solution_name"},
        )

    assert response.status_code == 422
    assert "imported_skills: org/missing not in registry" in response.json()["detail"]


def test_authoring_validate_rejects_workspace_escape(tmp_path: Path) -> None:
    with _client(tmp_path) as client:
        response = client.post(
            "/api/sessions/session-1/skill-validate",
            json={"path": "../outside"},
        )

    assert response.status_code == 400
    assert response.json() == {"detail": "path 不能超出当前工作区"}


def test_authoring_validate_checks_session_owner(tmp_path: Path) -> None:
    _write_skill(tmp_path / "skill_data")

    with _client(tmp_path, owner="user-2") as client:
        response = client.post(
            "/api/sessions/session-1/skill-validate",
            json={"path": "skill_data"},
        )

    assert response.status_code == 403
    assert response.json() == {"detail": "Access denied"}


def test_authoring_validate_rejects_symlinked_input(tmp_path: Path) -> None:
    skill = tmp_path / "skill_data"
    skill.mkdir()
    outside = tmp_path.parent / f"{tmp_path.name}-outside"
    _write_skill(outside)
    (skill / "SKILL.md").symlink_to(outside / "SKILL.md")
    try:
        with _client(tmp_path) as client:
            response = client.post(
                "/api/sessions/session-1/skill-validate",
                json={"path": "skill_data"},
            )
    finally:
        shutil.rmtree(outside)

    assert response.status_code == 422
    assert response.json() == {
        "detail": "校验内容不允许符号链接：skill_data/SKILL.md"
    }
