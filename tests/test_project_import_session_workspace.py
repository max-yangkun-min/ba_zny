from __future__ import annotations

import io
import json
import tarfile
from pathlib import Path

from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_agent_board_store, get_engine, get_user_db


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    return TestClient(create_app(workspace=workspace, skills_path=skills))


def _auth(user_id: str = "u1") -> dict[str, str]:
    user_db = get_user_db()
    if user_db.get_by_id(user_id) is None:
        user_db.ensure_casdoor_user(user_id, f"user-{user_id}")
    token = get_current_auth_harness().issue_token(
        sub=user_id,
        preferred_username=f"user-{user_id}",
    )
    return {"Authorization": f"Bearer {token}"}


def _add_json(tar: tarfile.TarFile, name: str, payload: object) -> None:
    raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    info = tarfile.TarInfo(name)
    info.size = len(raw)
    tar.addfile(info, io.BytesIO(raw))


def _add_file(tar: tarfile.TarFile, name: str, text: str) -> None:
    raw = text.encode("utf-8")
    info = tarfile.TarInfo(name)
    info.size = len(raw)
    tar.addfile(info, io.BytesIO(raw))


def _build_archive() -> bytes:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as tar:
        _add_json(
            tar,
            "export/manifest.json",
            {
                "version": 1,
                "project": {
                    "name": "导入项目",
                    "description": "",
                    "workspace_path": "/root/exported-app",
                    "create_mode": "local",
                },
                "workspace_paths": [],
            },
        )
        _add_json(tar, "export/agent_configs.json", [])
        _add_json(
            tar,
            "export/board_sessions.json",
            [
                {
                    "session_id": "old-session",
                    "session_type": "conversation",
                    "label": "开发对话",
                    "solution_id": "general_chat",
                    "biz_role_id": "default",
                }
            ],
        )
        _add_json(tar, "export/tasks.json", [])
        _add_json(tar, "export/task_events.json", [])
        _add_file(tar, "export/project_files/app.txt", "restored\n")
        _add_file(tar, "export/sessions/old-session/.blade/history.jsonl", "")
        _add_file(
            tar,
            "export/sessions/old-session/.blade/session-skills/.sources.json",
            "[]",
        )
        _add_file(
            tar,
            "export/sessions/old-session/.blade/session-skills/local/ping/SKILL.md",
            "---\nname: local/ping\ndescription: 回复 pong\n---\npong\n",
        )
    return buffer.getvalue()


def test_imported_sessions_use_project_workspace(tmp_path: Path) -> None:
    client = _make_client(tmp_path)

    response = client.post(
        "/api/agent-board/projects/import",
        headers=_auth(),
        files={"file": ("project.tar.gz", _build_archive(), "application/gzip")},
        data={"workspace_path": "/root/imported-app"},
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["session_count"] == 1
    store = get_agent_board_store()
    engine = get_engine()
    linked = store.list_sessions(body["project_id"])
    assert len(linked) == 1
    session_id = linked[0].session_id
    assert engine.session_manager.index.get(session_id).workspace_path is None
    workspace = engine.session_manager.sandbox_workspace_for_session(session_id)
    assert (workspace / "app.txt").read_text(encoding="utf-8") == "restored\n"
    # 归档里的会话 Skill 要铺回运行目录，智能体才能感知（技能根已迁到 runtime）
    skill_root = engine.session_manager.sandbox_skill_root(session_id)
    assert (skill_root / "local" / "ping" / "SKILL.md").read_text(
        encoding="utf-8"
    ).startswith("---\nname: local/ping")
    assert "local/ping" in [
        item.skill_id for item in engine.skill_registry.get_session_skills(skill_root)
    ]
