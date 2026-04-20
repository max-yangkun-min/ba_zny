"""API-level tests for GET /api/skills/{id} including stages/parallel_modes."""

from __future__ import annotations

import textwrap
from pathlib import Path

import jwt
from fastapi.testclient import TestClient

from blade_agent.server import auth as server_auth
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_user_db


def _make_token(user_id: str, username: str = "tester") -> str:
    return jwt.encode(
        {"sub": user_id, "username": username},
        server_auth.JWT_SECRET,
        algorithm=server_auth.JWT_ALGORITHM,
    )


def _auth(user_id: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {_make_token(user_id)}"}


def _make_client(tmp_path: Path) -> tuple[TestClient, str]:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir()
    skills.mkdir()
    # 预埋一个测试 skill
    demo = skills / "demo____skill"
    demo.mkdir(parents=True)
    (demo / "SKILL.md").write_text(
        textwrap.dedent(
            """\
            ---
            name: demo/skill
            description: 用于测试的 skill
            stages:
              - id: planning
                name: 前置规划
                steps:
                  - {n: 1, label: 态势分析}
                  - {n: 2, label: 威胁识别}
              - id: execution
                name: 打击执行
                steps:
                  - {n: 3, label: 武器配置}
            parallel_modes:
              - {id: defense, name: 防御优先, prompt_hint: 最大化生存}
              - {id: attack, name: 攻击优先, prompt_hint: 最大化毁伤}
            ---
            body
            """
        ).strip() + "\n",
        encoding="utf-8",
    )
    app = create_app(workspace=workspace, skills_path=skills)
    user = get_user_db().create("tester", "secret-123")
    return TestClient(app), user.id


def test_get_skill_returns_stages_and_parallel_modes(tmp_path: Path) -> None:
    client, user_id = _make_client(tmp_path)
    resp = client.get("/api/skills/demo/skill", headers=_auth(user_id))
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert "stages" in body
    assert "parallel_modes" in body

    # stages 结构：包含 id / name / 嵌套 steps[{n, label}]
    assert body["stages"] == [
        {
            "id": "planning",
            "name": "前置规划",
            "steps": [
                {"n": 1, "label": "态势分析"},
                {"n": 2, "label": "威胁识别"},
            ],
        },
        {
            "id": "execution",
            "name": "打击执行",
            "steps": [{"n": 3, "label": "武器配置"}],
        },
    ]

    # parallel_modes 结构：id / name / prompt_hint
    assert body["parallel_modes"] == [
        {"id": "defense", "name": "防御优先", "prompt_hint": "最大化生存"},
        {"id": "attack", "name": "攻击优先", "prompt_hint": "最大化毁伤"},
    ]


def test_get_skill_without_stages_returns_empty_arrays(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir()
    skills.mkdir()
    plain = skills / "demo____plain"
    plain.mkdir(parents=True)
    (plain / "SKILL.md").write_text(
        "---\nname: demo/plain\ndescription: 无新字段\n---\nbody\n",
        encoding="utf-8",
    )
    app = create_app(workspace=workspace, skills_path=skills)
    user = get_user_db().create("tester", "secret-123")
    client = TestClient(app)

    resp = client.get("/api/skills/demo/plain", headers=_auth(user.id))
    assert resp.status_code == 200, resp.text
    body = resp.json()
    # 未声明的 skill：返回空 list 而不是 null 或缺失
    assert body["stages"] == []
    assert body["parallel_modes"] == []
