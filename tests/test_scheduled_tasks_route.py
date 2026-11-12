"""REST tests for scheduled task routes."""

from __future__ import annotations

import pytest

from pathlib import Path

from fastapi.testclient import TestClient

from tests._helpers.app_runtime import offline_maintenance as offline_maintenance  # noqa: F401
from auth_test_utils import get_current_auth_harness
from blade_auth_client import CasdoorClaims
from blade_agent.server import deps
from blade_agent.server.api_key_middleware import flush_buffer_once
from blade_agent.server.app import create_app
from blade_agent.server.routes.scheduled_tasks import ScheduledTaskUpdateRequest
from blade_agent.server.auth_setup import get_auth


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    app = create_app(workspace=workspace)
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
    headers = _casdoor_auth(user_id)
    client.get("/api/scheduled-tasks", headers=headers)
    session_id = deps.get_engine().create_session(intent="安排日报", user_id=user_id, solution_id="general_chat", defer_solution_init=True)
    body = {
        "source_session_id": session_id,
        "script": "exit 1",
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
    assert client.get(f"/api/scheduled-tasks/{task['id']}", headers=_casdoor_auth("u1")).json()["state"] == "deleted"


def test_update_bool_fields_reject_null_and_openapi_schema_is_not_nullable(
    tmp_path: Path,
) -> None:
    client = _make_client(tmp_path)
    task = _create_task(client)

    response = client.patch(
        f"/api/scheduled-tasks/{task['id']}",
        headers=_casdoor_auth("u1"),
        json={"enabled": None},
    )
    assert response.status_code == 422

    # `/openapi.json` 现在由 Go 网关生成（#4443），Python 不再发布自己的文档。
    # 这里校验的是字段约束本身，直接从模型导出 schema，与文档的归属无关。
    schema = ScheduledTaskUpdateRequest.model_json_schema()["properties"]
    assert schema["enabled"]["type"] == "boolean"
    assert "anyOf" not in schema["enabled"]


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
    task = _create_task(client)
    resp = client.patch(f"/api/scheduled-tasks/{task['id']}", headers=_casdoor_auth("u1"), json={"cron": "not cron"})
    assert resp.status_code == 422
    assert "cron" in resp.json()["detail"]


@pytest.mark.parametrize("script", ["exit 1", None], ids=["script-check", "direct-agent"])
def test_calendar_range_and_occurrence_limits(tmp_path: Path, script) -> None:
    client = _make_client(tmp_path)
    _create_task(client, cron="0 9 * * *", script=script)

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

    bad = client.patch(f"/api/scheduled-tasks/{ok.json()[0]['task_id']}", headers=_casdoor_auth("u1"), json={"cron": "* * * * *"})
    assert bad.status_code == 422


@pytest.mark.usefixtures("offline_maintenance")
def test_execution_keeps_frozen_business_role_after_creator_deletion(tmp_path, monkeypatch):
    from blade_agent.server.scheduled_task_binding import execution_binding
    client = _make_client(tmp_path)
    task = _create_task(client)
    engine = deps.get_engine()
    stored = deps.get_scheduled_task_store().get("u1", task["id"])
    import json
    creator = engine.session_manager.index.list("u1")[0].id
    engine.delete_session(creator)
    def reject_live_upgrade(**kwargs):
        pytest.fail("task execution must not upgrade the captured builtin skills")

    monkeypatch.setattr(engine, "upgrade_builtin_solution_skill_snapshot", reject_live_upgrade)
    binding = execution_binding(engine, task["id"], json.loads(stored.binding_json))
    execution = engine.create_session(
        intent="日报执行", user_id="u1", workspace_path=stored.workdir,
        defer_solution_init=True, **binding,
        scheduled_task={"task_id": task["id"], "exit_code": 1, "script_output": "new invoices"},
    )
    solution = engine.get_session_solution(execution)
    assert solution.id == "general_chat"
    assert solution.ref is None
    assert solution.source_dir == engine.session_manager.blade_meta_dir(execution) / "session-solution"
    assert engine.session_manager.index.scheduled_task_context(execution)["script_output"] == "new invoices"
    assert execution not in [item.id for item in engine.session_manager.index.list("u1")]
    assert execution in [item.id for item in engine.session_manager.index.list("u1", include_scheduled=True)]
    assert engine.session_manager.index.get(execution) is not None


@pytest.mark.usefixtures("offline_maintenance")
def test_workbench_builtin_entry_and_paginated_run_output(tmp_path):
    from datetime import datetime, timedelta, timezone
    client = _make_client(tmp_path)
    created = client.post("/api/sessions", headers=_casdoor_auth(), json={"solution_id": "scheduled_tasks"})
    assert created.status_code == 200, created.text
    task = _create_task(client)
    summary = client.get("/api/scheduled-tasks", headers=_casdoor_auth()).json()[0]
    assert not {"script", "prompt", "description", "workdir"} & summary.keys()
    assert client.get(f"/api/scheduled-tasks/{task['id']}", headers=_casdoor_auth()).json()["script"]
    store = deps.get_scheduled_task_store()
    now = datetime.now(timezone.utc)
    ids = []
    for i in range(25):
        run = store.create_run(task["id"], "u1", triggered_at=now + timedelta(minutes=i))
        store.record_script("u1", run.id, output="x" * (100 * 1024), exit_code=0, error=None)
        ids.append(run.id)
    path = f"/api/scheduled-tasks/{task['id']}/runs"
    page = client.get(path, headers=_casdoor_auth())
    assert page.status_code == 200
    assert len(page.content) < 2 * 1024 * 1024
    assert all(run["script_output"] is None for run in page.json())
    assert [run["id"] for run in page.json()] == list(reversed(ids))[:10]
    older = client.get(path, headers=_casdoor_auth(), params={"offset": 20})
    assert [run["id"] for run in older.json()] == list(reversed(ids))[20:]
    selected = client.get(path, headers=_casdoor_auth(), params={"run_id": ids[0]})
    assert [run["id"] for run in selected.json()] == [ids[0]]
    assert selected.json()[0]["script_output"] == "x" * (100 * 1024)
    assert client.get(path, headers=_casdoor_auth("u2"), params={"run_id": ids[0]}).status_code == 404


@pytest.mark.usefixtures("offline_maintenance")
def test_sdk_session_can_disable_schedules_without_affecting_default_sessions(tmp_path):
    client = _make_client(tmp_path)
    headers = _casdoor_auth()
    # Initialize auth before creating the source sessions.
    client.get("/api/scheduled-tasks", headers=headers)
    response = client.post("/api/sessions", headers=headers, json={
        "solution_id": "general_chat", "disable_tools": ["platform:schedule"],
    })
    assert response.status_code == 200, response.text
    disabled = response.json()["session_id"]
    assert deps.get_engine().get_session(disabled).disable_tools == ("platform:schedule",)
    payload = {"title": "日报", "prompt": "整理日报", "cron": "0 9 * * *", "source_session_id": disabled}
    denied = client.post("/api/scheduled-tasks", headers=headers, json=payload)
    assert denied.status_code == 422
    assert "关闭" in denied.json()["detail"]
    response = client.post("/api/sessions", headers=headers, json={"solution_id": "general_chat"})
    assert response.status_code == 200, response.text
    payload["source_session_id"] = response.json()["session_id"]
    created = client.post("/api/scheduled-tasks", headers=headers, json=payload)
    assert created.status_code == 201
    assert created.json()["script"] is None
    assert created.json()["state"] == "active"


@pytest.mark.parametrize("lifetime,expected", [("renewed", 624), ("long-lived", 1441)])
def test_calendar_covers_a_full_month_of_legal_half_hour_tasks(tmp_path, lifetime, expected):
    from datetime import datetime, timezone
    import sqlalchemy as sa
    from blade_agent.server.scheduled_tasks import ScheduledTaskStore
    from blade_agent.server.db_models import ScheduledTaskRow
    from blade_agent.server.routes.scheduled_tasks import _calendar_occurrences

    start = datetime(2026, 11, 1, tzinfo=timezone.utc)
    end = datetime(2026, 12, 1, tzinfo=timezone.utc)
    store = ScheduledTaskStore(tmp_path / "calendar.db")
    task = store.create("owner", title="定时检查", prompt="检查新增工作", cron="*/30 * * * *", now=start)
    if lifetime == "renewed":
        task = store.update("owner", task.id, renew=True, now=datetime(2026, 11, 7, tzinfo=timezone.utc))
    else:
        with store._sessionmaker.begin() as session:
            session.execute(sa.update(ScheduledTaskRow).where(ScheduledTaskRow.id == task.id).values(expires_at=None))
        task = store.get("owner", task.id)
    assert len(_calendar_occurrences(task, start=start, end=end)) == expected
