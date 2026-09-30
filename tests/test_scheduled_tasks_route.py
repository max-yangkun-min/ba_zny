"""REST tests for scheduled task routes."""

from __future__ import annotations

import pytest

from pathlib import Path

from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_auth_client import CasdoorClaims
from blade_agent.server import deps
from blade_agent.server.api_key_middleware import flush_buffer_once
from blade_agent.server.app import create_app
from blade_agent.server.auth_setup import get_auth


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    app = create_app(workspace=workspace, skills_path=skills)
    return TestClient(app)


def _casdoor_auth(user_id: str = "u1") -> dict[str, str]:
    token = get_current_auth_harness().issue_token(
        sub=user_id,
        preferred_username=f"user-{user_id}",
    )
    return {"Authorization": f"Bearer {token}"}


def _bearer(key: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {key}"}


def _create_task(client: TestClient, user_id: str = "u1", **overrides) -> dict:
    body = {
        "title": "日报",
        "prompt": "生成日报",
        "cron": "0 9 * * *",
        "timezone": "Asia/Shanghai",
    }
    body.update(overrides)
    resp = client.post("/api/scheduled-tasks", headers=_casdoor_auth(user_id), json=body)
    assert resp.status_code == 201
    return resp.json()


def test_crud_and_start_stop(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    task = _create_task(client)

    listed = client.get("/api/scheduled-tasks", headers=_casdoor_auth("u1"))
    assert listed.status_code == 200
    assert [item["id"] for item in listed.json()] == [task["id"]]

    patched = client.patch(
        f"/api/scheduled-tasks/{task['id']}",
        headers=_casdoor_auth("u1"),
        json={"title": "周报", "enabled": False},
    )
    assert patched.status_code == 200
    assert patched.json()["title"] == "周报"
    assert patched.json()["enabled"] is False

    started = client.post(f"/api/scheduled-tasks/{task['id']}/start", headers=_casdoor_auth("u1"))
    assert started.status_code == 200
    assert started.json()["enabled"] is True

    stopped = client.post(f"/api/scheduled-tasks/{task['id']}/stop", headers=_casdoor_auth("u1"))
    assert stopped.status_code == 200
    assert stopped.json()["enabled"] is False

    deleted = client.delete(f"/api/scheduled-tasks/{task['id']}", headers=_casdoor_auth("u1"))
    assert deleted.status_code == 204
    assert client.get(f"/api/scheduled-tasks/{task['id']}", headers=_casdoor_auth("u1")).status_code == 404


def test_update_bool_fields_reject_null_and_openapi_schema_is_not_nullable(
    tmp_path: Path,
) -> None:
    client = _make_client(tmp_path)
    task = _create_task(client)

    response = client.patch(
        f"/api/scheduled-tasks/{task['id']}",
        headers=_casdoor_auth("u1"),
        json={"enabled": None, "skip_confirmations": None},
    )
    assert response.status_code == 422

    schema = client.get("/openapi.json").json()["components"]["schemas"][
        "ScheduledTaskUpdateRequest"
    ]["properties"]
    assert schema["enabled"]["type"] == "boolean"
    assert "anyOf" not in schema["enabled"]
    assert schema["skip_confirmations"]["type"] == "boolean"
    assert "anyOf" not in schema["skip_confirmations"]


def test_token_auth_and_runs(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    assert client.get("/api/scheduled-tasks").status_code == 401

    client.get("/api/user/api-keys/", headers=_casdoor_auth("u1"))
    plaintext = get_auth().issue_personal_access_token(
        CasdoorClaims(sub="u1", preferred_username="user-u1"),
        name="scheduled-api",
    )
    deps.get_api_key_store().create_with_plaintext("u1", "scheduled-api", plaintext)
    task = _create_task(client)
    deps.get_scheduled_task_store().create_run(
        task["id"],
        "u1",
        status="completed",
        session_id="session-1",
    )
    flush_buffer_once(deps.get_api_key_store(), deps.get_api_key_last_used_buffer())

    resp = client.get(f"/api/scheduled-tasks/{task['id']}/runs", headers=_bearer(plaintext))
    assert resp.status_code == 200
    assert resp.json()[0]["session_id"] == "session-1"


def test_cross_user_access_returns_404(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    task = _create_task(client, "owner")

    assert (
        client.get(f"/api/scheduled-tasks/{task['id']}", headers=_casdoor_auth("attacker")).status_code
        == 404
    )
    assert (
        client.patch(
            f"/api/scheduled-tasks/{task['id']}",
            headers=_casdoor_auth("attacker"),
            json={"title": "stolen"},
        ).status_code
        == 404
    )
    assert (
        client.get(
            f"/api/scheduled-tasks/{task['id']}/runs",
            headers=_casdoor_auth("attacker"),
        ).status_code
        == 404
    )


def test_invalid_cron_returns_422(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    resp = client.post(
        "/api/scheduled-tasks",
        headers=_casdoor_auth("u1"),
        json={"title": "bad", "prompt": "bad", "cron": "not cron"},
    )
    assert resp.status_code == 422
    assert "cron" in resp.json()["detail"]


def test_calendar_range_and_occurrence_limits(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    _create_task(client, cron="0 9 * * *")

    # Use future dates so occurrences are after the task's created_at
    from datetime import datetime, timedelta, timezone as tz
    now = datetime.now(tz.utc)
    future_start = (now + timedelta(days=1)).strftime("%Y-%m-%dT00:00:00Z")
    future_end = (now + timedelta(days=3)).strftime("%Y-%m-%dT23:59:59Z")

    ok = client.get(
        "/api/scheduled-tasks/calendar",
        headers=_casdoor_auth("u1"),
        params={"from": future_start, "to": future_end},
    )
    assert ok.status_code == 200
    assert len(ok.json()[0]["occurrences"]) == 3

    wide_start = (now - timedelta(days=120)).strftime("%Y-%m-%dT00:00:00Z")
    wide_end = now.strftime("%Y-%m-%dT00:00:00Z")
    too_wide = client.get(
        "/api/scheduled-tasks/calendar",
        headers=_casdoor_auth("u1"),
        params={"from": wide_start, "to": wide_end},
    )
    assert too_wide.status_code == 422

    _create_task(client, cron="* * * * *")
    one_day_start = future_start
    one_day_end = (now + timedelta(days=2)).strftime("%Y-%m-%dT00:00:00Z")
    too_many = client.get(
        "/api/scheduled-tasks/calendar",
        headers=_casdoor_auth("u1"),
        params={"from": one_day_start, "to": one_day_end},
    )
    assert too_many.status_code == 422
