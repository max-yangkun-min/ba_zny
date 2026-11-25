"""API-level tests for GET /api/skills/{id} including stages/parallel_modes."""

from __future__ import annotations

import pytest

import textwrap
from pathlib import Path

from fastapi.testclient import TestClient

from blade_agent.server.app import create_app
from blade_agent.server.deps import get_engine, get_user_db
from auth_test_utils import get_current_auth_harness
from tests._helpers import make_skill_disk_path


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


def _auth(user_id: str, username: str = "tester") -> dict[str, str]:
    token = get_current_auth_harness().issue_token(sub=user_id, preferred_username=username)
    return {"Authorization": f"Bearer {token}"}


def _make_client(tmp_path: Path) -> tuple[TestClient, str]:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir()
    skills.mkdir()
    demo = skills / make_skill_disk_path("demo", "skill")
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
    app = create_app(workspace=workspace)
    get_engine().skill_registry.fetch_remote_content = lambda name, **_kwargs: (skills / name / "SKILL.md").read_text(encoding="utf-8") if (skills / name / "SKILL.md").is_file() else None
    user = get_user_db().ensure_casdoor_user("tester", "tester")
    return TestClient(app), user.id


def test_get_skill_returns_stages_and_parallel_modes(tmp_path: Path) -> None:
    client, user_id = _make_client(tmp_path)
    resp = client.get("/api/skills/demo/skill", headers=_auth(user_id))
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert "stages" in body
    assert "parallel_modes" in body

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

    assert body["parallel_modes"] == [
        {"id": "defense", "name": "防御优先", "prompt_hint": "最大化生存"},
        {"id": "attack", "name": "攻击优先", "prompt_hint": "最大化毁伤"},
    ]


def test_get_skill_without_stages_returns_empty_arrays(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir()
    skills.mkdir()
    plain = skills / make_skill_disk_path("demo", "plain")
    plain.mkdir(parents=True)
    (plain / "SKILL.md").write_text(
        "---\nname: demo/plain\ndescription: 无新字段\n---\nbody\n",
        encoding="utf-8",
    )
    app = create_app(workspace=workspace)
    get_engine().skill_registry.fetch_remote_content = lambda name, **_kwargs: (skills / name / "SKILL.md").read_text(encoding="utf-8") if (skills / name / "SKILL.md").is_file() else None
    user = get_user_db().ensure_casdoor_user("tester", "tester")
    client = TestClient(app)

    resp = client.get("/api/skills/demo/plain", headers=_auth(user.id))
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["stages"] == []
    assert body["parallel_modes"] == []


def test_list_scenario_resources_from_bladehub(tmp_path: Path, monkeypatch) -> None:
    client, user_id = _make_client(tmp_path)
    engine = get_engine()

    def _fake_list_remote_scenario_resources(token: str | None, *, limit: int = 500):
        assert token
        assert limit == 20
        return [
            {
                "resource_id": "r-1",
                "resource_name": "写PPT场景",
                "name": "写PPT",
                "description": "自动化生成PPT",
                "prompt_template": "请生成：{user_input}",
                "skills": ["daily/Office文档生成"],
                "preview_urls": [{"name": "预览", "url": "https://example.com"}],
                "init_script": "echo init",
                "icon": "briefcase",
            }
        ]

    monkeypatch.setattr(
        engine.skill_registry,
        "list_remote_scenario_resources",
        _fake_list_remote_scenario_resources,
    )

    resp = client.get("/api/skills/scenario-resources?limit=20", headers=_auth(user_id))
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert "items" in body
    assert len(body["items"]) == 1
    assert body["items"][0]["name"] == "写PPT"


def test_search_excludes_builtins_before_filling_result_quota(
    tmp_path, monkeypatch
) -> None:
    from blade_agent.host.skills.registry import SkillMeta

    client, user_id = _make_client(tmp_path)
    engine = get_engine()
    builtins = [
        SkillMeta(
            skill_id=f"platform-{i}", description="skill", source_kind="container"
        )
        for i in range(6)
    ]
    monkeypatch.setattr(engine, "_builtin_skills", builtins)
    hub = [
        SkillMeta(skill_id="platform-0", description="skill", local=False),
        SkillMeta(skill_id="hub/one", description="skill", local=False),
    ]
    monkeypatch.setattr(
        engine._skill_registry,
        "search_hub",
        lambda _q, *, top_k, **_kwargs: hub[:top_k],
    )
    response = client.get(
        "/api/skills/search",
        params={"q": "skill", "limit": 2, "include_builtin": "false"},
        headers=_auth(user_id),
    )
    assert response.status_code == 200
    results = response.json()["results"]
    assert [item["skill_id"] for item in results] == ["hub/one"]
    assert not any(item["builtin"] for item in results)
    developer = client.get(
        "/api/skills/search", params={"q": "skill", "limit": 2}, headers=_auth(user_id)
    )
    assert developer.status_code == 200
    assert developer.json()["results"][0]["builtin"] is True


def test_skill_search_preserves_local_results_and_reports_hub_error(
    tmp_path, monkeypatch
) -> None:
    from blade_agent.host.skills.registry import SkillMeta
    from blade_agent.host.skills.registry_errors import SkillHubError

    client, user_id = _make_client(tmp_path)
    engine = get_engine()
    monkeypatch.setattr(
        engine,
        "_builtin_skills",
        [SkillMeta(skill_id="local-skill", description="本地技能", source_kind="builtin")],
    )

    def _fail_hub(*_args, **_kwargs):
        raise SkillHubError(504, "Blade Hub 请求超时，请稍后重试")

    monkeypatch.setattr(engine._skill_registry, "search_hub", _fail_hub)

    response = client.get(
        "/api/skills/search",
        params={"q": "local-skill", "limit": 5},
        headers=_auth(user_id),
    )

    assert response.status_code == 200
    body = response.json()
    assert [item["skill_id"] for item in body["results"]] == ["local-skill"]
    assert body["hub_error"] == "Blade Hub 请求超时，请稍后重试"
