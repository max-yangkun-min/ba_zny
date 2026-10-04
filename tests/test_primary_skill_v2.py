"""Integration tests for v2 primary-skill binding (design-v2.md)."""

from __future__ import annotations

import pytest

import json
import os
import shutil
import textwrap
from pathlib import Path

from fastapi.testclient import TestClient

from blade_agent.host.sessions.index import SessionIndex
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_user_db, get_engine
from auth_test_utils import get_current_auth_harness
from tests._helpers import make_skill_disk_path


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


# ---------------------------------------------------------------------------
# SessionIndex migration: primary_skill_id column is added + round-trips
# ---------------------------------------------------------------------------


def test_session_index_stores_primary_skill_id(tmp_path: Path) -> None:
    idx = SessionIndex(tmp_path)
    info = idx.create(
        "sess-1",
        "intent",
        user_id="u1",
        primary_skill_id="航母编队多轴反舰饱和打击",
    )
    assert info.primary_skill_id == "航母编队多轴反舰饱和打击"

    roundtripped = idx.get("sess-1")
    assert roundtripped is not None
    assert roundtripped.primary_skill_id == "航母编队多轴反舰饱和打击"


def test_session_index_defaults_primary_skill_id_to_none(tmp_path: Path) -> None:
    idx = SessionIndex(tmp_path)
    info = idx.create("sess-2", "intent", user_id="u1")
    assert info.primary_skill_id is None
    assert idx.get("sess-2").primary_skill_id is None


# ---------------------------------------------------------------------------
# Engine.create_session + SessionManager snapshot helpers
# ---------------------------------------------------------------------------


def _auth(user_id: str, username: str = "tester") -> dict[str, str]:
    token = get_current_auth_harness().issue_token(sub=user_id, preferred_username=username)
    return {"Authorization": f"Bearer {token}"}


def _bootstrap(tmp_path: Path, *, with_skill: bool = True) -> tuple[TestClient, str]:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir()
    skills.mkdir()
    if with_skill:
        demo = skills / make_skill_disk_path("demo", "skill")
        demo.mkdir(parents=True)
        (demo / "SKILL.md").write_text(
            textwrap.dedent(
                """\
                ---
                name: demo/skill
                description: 测试主 skill
                stages:
                  - id: planning
                    name: 前置规划
                    steps:
                      - {n: 1, label: 态势分析}
                  - id: execution
                    name: 打击执行
                    steps:
                      - {n: 2, label: 武器配置}
                parallel_modes:
                  - {id: defense, name: 防御优先, prompt_hint: 保命优先}
                ---
                body
                """
            ).strip()
            + "\n",
            encoding="utf-8",
        )
    env_keys = ("BLADE_SKILL_PATHS", "SKILLS_PATH", "BLADE_SKILL_DOWNLOAD_CACHE")
    old_env = {key: os.environ.get(key) for key in env_keys}
    try:
        for key in env_keys:
            os.environ.pop(key, None)
        app = create_app(workspace=workspace)
    finally:
        for key, value in old_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
    engine = get_engine()
    registry = engine.skill_registry
    registry.list_installed_skills = lambda token, **kwargs: [{"id": "demo/skill"}] if with_skill else []
    def download(skill_id, destination, **kwargs):
        if not with_skill or skill_id != "demo/skill":
            return None
        target = destination / skill_id
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copytree(skills / skill_id, target, dirs_exist_ok=True)
        return registry.resolve_skill(skill_id, destination)
    registry.download_skill = download
    user = get_user_db().ensure_casdoor_user("tester", "tester")
    return TestClient(app), user.id


def test_create_session_with_primary_skill_id_writes_snapshot(tmp_path: Path) -> None:
    client, user_id = _bootstrap(tmp_path)
    resp = client.post(
        "/api/sessions",
        headers=_auth(user_id),
        json={"intent": "start", "primary_skill_id": "demo/skill"},
    )
    assert resp.status_code == 200, resp.text
    session_id = resp.json()["session_id"]

    # session 记录携带 primary_skill_id
    detail = client.get(f"/api/sessions/{session_id}", headers=_auth(user_id)).json()
    assert detail["primary_skill_id"] == "demo/skill"

    # snapshot 文件存在且结构正确
    snapshot = detail["primary_skill_snapshot"]
    assert snapshot is not None
    assert snapshot["version"] == 1
    assert snapshot["skill_id"] == "demo/skill"
    assert snapshot["stages"] == [
        {
            "id": "planning",
            "name": "前置规划",
            "steps": [{"n": 1, "label": "态势分析"}],
        },
        {
            "id": "execution",
            "name": "打击执行",
            "steps": [{"n": 2, "label": "武器配置"}],
        },
    ]
    assert snapshot["parallel_modes"] == [
        {"id": "defense", "name": "防御优先", "prompt_hint": "保命优先"},
    ]
    assert "captured_at" in snapshot

    # 快照是文件持久化的，而不是临时构造
    workspace = tmp_path / "workspace"
    snapshot_path = workspace / session_id / ".blade" / "primary-skill.json"
    assert snapshot_path.exists()
    reloaded = json.loads(snapshot_path.read_text(encoding="utf-8"))
    assert reloaded["skill_id"] == "demo/skill"


def test_create_session_with_unknown_skill_returns_422(tmp_path: Path) -> None:
    client, user_id = _bootstrap(tmp_path)
    resp = client.post(
        "/api/sessions",
        headers=_auth(user_id),
        json={"intent": "start", "primary_skill_id": "does/not/exist"},
    )
    assert resp.status_code == 422
    assert "does/not/exist" in resp.json()["detail"]


def test_create_session_without_primary_skill_leaves_snapshot_null(tmp_path: Path) -> None:
    client, user_id = _bootstrap(tmp_path, with_skill=False)
    resp = client.post(
        "/api/sessions",
        headers=_auth(user_id),
        json={"intent": "no-skill"},
    )
    assert resp.status_code == 200, resp.text
    session_id = resp.json()["session_id"]

    detail = client.get(f"/api/sessions/{session_id}", headers=_auth(user_id)).json()
    assert detail["primary_skill_id"] is None
    assert detail["primary_skill_snapshot"] is None


def test_retired_resync_is_unavailable_and_does_not_mutate_primary_skill_id(tmp_path: Path) -> None:
    client, user_id = _bootstrap(tmp_path)
    session_id = client.post(
        "/api/sessions",
        headers=_auth(user_id),
        json={"intent": "start", "primary_skill_id": "demo/skill"},
    ).json()["session_id"]

    before = client.get(f"/api/sessions/{session_id}", headers=_auth(user_id)).json()[
        "primary_skill_id"
    ]
    resync = client.post(
        f"/api/sessions/{session_id}/skills:resync", headers=_auth(user_id),
    )
    assert resync.status_code == 404, resync.text
    after = client.get(f"/api/sessions/{session_id}", headers=_auth(user_id)).json()[
        "primary_skill_id"
    ]
    assert before == after == "demo/skill"
