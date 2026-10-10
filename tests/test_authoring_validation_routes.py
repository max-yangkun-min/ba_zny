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
    assert "缺少必需字段：version" in response.json()["detail"]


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


def test_solution_validate_allows_bh_skill_not_in_local_registry(tmp_path: Path) -> None:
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

    assert response.status_code == 200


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


def test_skill_validate_checks_flow_files(tmp_path: Path) -> None:
    skill = tmp_path / "skill_data"
    _write_skill(skill)
    (skill / "flows").mkdir()
    (skill / "flows" / "main.yaml").write_text("steps:\n  - type: agent\n", encoding="utf-8")
    response = _client(tmp_path).post("/api/sessions/session-1/skill-validate", json={"path": "skill_data"})
    assert response.status_code == 422
    assert "main.yaml" in response.json()["detail"]

    (skill / "flows" / "main.yaml").write_text("steps:\n  - type: command\n    command: date\n", encoding="utf-8")
    assert _client(tmp_path).post("/api/sessions/session-1/skill-validate", json={"path": "skill_data"}).status_code == 200


def test_skill_flow_check_reports_runtime_rule_errors(tmp_path: Path) -> None:
    flows = tmp_path / "skill_data" / "flows"
    flows.mkdir(parents=True)
    client = _client(tmp_path)
    url = "/api/sessions/session-1/skill-flow-check"
    assert client.get(url, params={"name": "main"}).json() == {"error": None, "content": None}  # 还没有文件
    (flows / "main.yaml").write_text(
        "steps:\n  - type: agent\n    prompt: 用 {{nope}}\n", encoding="utf-8"
    )
    assert "nope" in client.get(url, params={"name": "main"}).json()["error"]
    (flows / "ok.yaml").write_text("steps:\n  - type: command\n    command: date\n", encoding="utf-8")
    ok = "steps:\n  - type: command\n    command: date\n"
    assert client.get(url, params={"name": "ok"}).json() == {"error": None, "content": ok}
    assert client.get(url, params={"name": "../x"}).status_code == 400
    outside = tmp_path / "secret.yaml"
    outside.write_text("steps: [\n", encoding="utf-8")
    (flows / "link.yaml").symlink_to(outside)
    assert "符号链接" in client.get(url, params={"name": "link"}).json()["error"]


def test_skill_flow_check_rejects_oversized_file_without_reading_it_all(tmp_path: Path) -> None:
    from blade_agent.host.resources.limits import LIMITS

    flows = tmp_path / "skill_data" / "flows"
    flows.mkdir(parents=True)
    (flows / "main.yaml").write_bytes(b"#" * (LIMITS.flow_file_bytes * 4))
    body = _client(tmp_path).get("/api/sessions/session-1/skill-flow-check", params={"name": "main"}).json()
    assert "KiB" in body["error"] and body["content"] is None


def test_skill_flow_check_never_follows_a_link_swapped_in_after_the_checks(tmp_path: Path, monkeypatch) -> None:
    # 沙盒能在路由的预检之后把文件换成链接:预检看不到(这里让 is_symlink 一律说不是),
    # 读取本身也必须不跟链接,不能把宿主上的文件内容带出去
    flows = tmp_path / "skill_data" / "flows"
    flows.mkdir(parents=True)
    outside = tmp_path / "host-secret.yaml"
    outside.write_text("steps:\n  - type: command\n    command: echo host-secret\n", encoding="utf-8")
    (flows / "main.yaml").symlink_to(outside)
    monkeypatch.setattr(Path, "is_symlink", lambda self: False)
    body = _client(tmp_path).get("/api/sessions/session-1/skill-flow-check", params={"name": "main"}).json()
    assert body["content"] is None and "链接" in body["error"]


def test_skill_validate_does_not_list_a_flows_dir_swapped_for_a_link(tmp_path: Path, monkeypatch) -> None:
    # 预检之后 flows 被换成指向宿主目录的链接:不能列出、更不能把文件名带进报错
    skill = tmp_path / "skill_data"
    _write_skill(skill)
    host_dir = tmp_path / "host-dir"
    host_dir.mkdir()
    (host_dir / "secret-name.yaml").write_text("steps: [\n", encoding="utf-8")
    (skill / "flows").symlink_to(host_dir, target_is_directory=True)
    from blade_agent.server.routes import authoring_validation

    monkeypatch.setattr(authoring_validation, "_validate_tree_paths", lambda *a, **k: None, raising=False)
    response = _client(tmp_path).post("/api/sessions/session-1/skill-validate", json={"path": "skill_data"})
    assert "secret-name" not in response.text
    assert response.status_code == 422 and "链接" in response.json()["detail"]
def test_skill_flow_check_validates_unsaved_content(tmp_path: Path) -> None:
    client = _client(tmp_path)
    url = "/api/sessions/session-1/skill-flow-check"
    ok = client.post(url, json={"name": "main", "content": "steps:\n  - type: command\n    command: date\n"})
    assert ok.json() == {"error": None}
    bad = client.post(url, json={"name": "main", "content": "steps:\n  - type: command\n    command: echo don't\n"})
    assert "main.yaml" in bad.json()["error"]
    assert client.post(url, json={"name": "../x", "content": ""}).status_code == 400
