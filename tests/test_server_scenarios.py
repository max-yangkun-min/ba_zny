"""REST API tests for /api/scenarios."""

from __future__ import annotations

import pytest

from pathlib import Path

from fastapi.testclient import TestClient

from blade_agent.server.app import create_app
from auth_test_utils import get_current_auth_harness


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    app = create_app(workspace=workspace, skills_path=skills)
    return TestClient(app)


def _auth(user_id: str = "u1") -> dict[str, str]:
    token = get_current_auth_harness().issue_token(
        sub=user_id,
        preferred_username=f"user-{user_id}",
    )
    return {"Authorization": f"Bearer {token}"}


def test_update_scenario_success(tmp_path: Path) -> None:
    client = _make_client(tmp_path)

    create_resp = client.post(
        "/api/scenarios",
        headers=_auth("u1"),
        json={
            "name": "写PPT",
            "prompt_template": "请处理：{user_input}",
            "skills": ["daily/Office文档生成"],
            "preview_urls": [{"name": "预览", "url": "https://example.com"}],
            "init_script": "echo init",
            "icon": "sparkles",
        },
    )
    assert create_resp.status_code == 200
    scenario_id = int(create_resp.json()["id"])

    update_resp = client.put(
        f"/api/scenarios/{scenario_id}",
        headers=_auth("u1"),
        json={
            "name": "写PPT-v2",
            "prompt_template": "请继续：{user_input}",
            "skills": ["daily/Office文档生成", "ops/debug"],
            "preview_urls": [{"name": "预览2", "url": "https://example.org"}],
            "init_script": "echo init-v2",
            "icon": "briefcase",
        },
    )
    assert update_resp.status_code == 200
    data = update_resp.json()
    assert data["id"] == scenario_id
    assert data["name"] == "写PPT-v2"
    assert data["skills"] == ["daily/Office文档生成", "ops/debug"]
    assert data["preview_urls"] == [{"name": "预览2", "url": "https://example.org"}]
    assert data["init_script"] == "echo init-v2"
    assert data["icon"] == "briefcase"


def test_update_scenario_cross_user_returns_404(tmp_path: Path) -> None:
    client = _make_client(tmp_path)

    create_resp = client.post(
        "/api/scenarios",
        headers=_auth("u1"),
        json={"name": "仅自己可见"},
    )
    assert create_resp.status_code == 200
    scenario_id = int(create_resp.json()["id"])

    update_resp = client.put(
        f"/api/scenarios/{scenario_id}",
        headers=_auth("u2"),
        json={"name": "hacked"},
    )
    assert update_resp.status_code == 404
