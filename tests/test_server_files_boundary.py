from __future__ import annotations

from pathlib import Path

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from blade_agent.server.app import create_app
from blade_agent.server.deps import get_engine, get_user_db
from blade_agent.server.routes._session_file_helpers import _resolve_sandbox_path
from auth_test_utils import get_current_auth_harness


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


def _auth(user_id: str = "u1") -> dict[str, str]:
    _ensure_user(user_id)
    token = get_current_auth_harness().issue_token(
        sub=user_id,
        preferred_username=f"user-{user_id}",
    )
    return {"Authorization": f"Bearer {token}"}


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    app = create_app(workspace=workspace, skills_path=skills)
    return TestClient(app)


def _ensure_user(user_id: str = "u1", username: str | None = None) -> None:
    user_db = get_user_db()
    if user_db.get_by_id(user_id) is None:
        username = username or f"user-{user_id}"
        user_db.ensure_casdoor_user(user_id, username)


def _create_session(user_id: str = "u1") -> tuple[str, Path]:
    _ensure_user(user_id)
    engine = get_engine()
    session_id = engine.create_session("file-boundary-test", user_id=user_id)
    user_workspace = engine.session_manager.sandbox_workspace_for_session(session_id)
    return session_id, user_workspace


def test_resolve_sandbox_path_rejects_legacy_workspace_blade_aliases(tmp_path: Path) -> None:
    _make_client(tmp_path)
    session_id, _ = _create_session()
    sandbox = get_engine().session_manager.user_workspace(session_id).resolve()

    for path in (
        "/workspace/.blade/history/foo.jsonl",
        "//workspace/.blade/history/foo.jsonl",
    ):
        with pytest.raises(HTTPException, match="Access denied") as exc_info:
            _resolve_sandbox_path(sandbox, path)
        assert exc_info.value.status_code == 403
