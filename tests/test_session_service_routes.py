"""Session ingress routing and write guard."""

import pytest
from fastapi.testclient import TestClient

from blade_agent.server import deps
from blade_agent.server.app import create_app
from blade_agent.server.session_service_routes import extract_session_id_from_path


def test_session_paths_exclude_other_resource_ids():
    assert extract_session_id_from_path("/api/sessions/session01/files/a") == "session01"
    assert extract_session_id_from_path("/api/browser-extension/sessions/session01/stop") == "session01"
    assert extract_session_id_from_path("/api/agent-board/projects/123") is None


@pytest.mark.usefixtures("offline_app_runtime")
def test_python_session_ingress_blocks_readonly_subagent_mutations(tmp_path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    app = create_app(workspace=workspace)
    index = deps.get_engine().session_manager.index
    index.create("parent", "Parent", user_id="alice")
    index.create(
        "child", "Child", user_id="alice", parent_session_id="parent",
        subagent_name="/root/Child", subagent_create_request_id="spawn",
        subagent_readonly=True,
    )

    client = TestClient(app)
    assert client.get("/api/sessions/child/stop").status_code == 404
    assert client.post("/api/sessions/parent/rewind").status_code == 401
    for path in (
        "/api/sessions/child/stop",
        "/api/sessions/child/resume",
        "/api/sessions/child/rewind",
        "/api/browser-extension/sessions/child/stop",
    ):
        response = client.post(path)
        assert response.status_code == 403
        assert response.json() == {"detail": "This session is read-only"}
