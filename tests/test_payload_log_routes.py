from __future__ import annotations

import pytest

from pathlib import Path

from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.host.sessions import PayloadRecord
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_engine, get_payload_log_store

from tests._helpers.payloads import go_payload_store, go_payload_url  # noqa: F401


pytestmark = [pytest.mark.process, pytest.mark.usefixtures("offline_app_runtime", "go_payload_store")]


def _auth(user_id: str = "u1") -> dict[str, str]:
    token = get_current_auth_harness().issue_token(
        sub=user_id,
        preferred_username=f"user-{user_id}",
    )
    return {"Authorization": f"Bearer {token}"}


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir()
    skills.mkdir()
    return TestClient(create_app(workspace=workspace))


def _insert_payload(
    client: TestClient,
    session_id: str,
    *,
    payload_id: str = "payload-1",
    content: str = "hello world",
    loop_name: str = "root",
) -> str:
    store = get_payload_log_store()
    record = PayloadRecord(
        id=payload_id,
        session_id=session_id,
        chat_run_id="run-1",
        model="model-a",
        request_body={
            "messages": [{"role": "user", "content": content}],
            "tools": [{"type": "function", "function": {"name": "tool_a"}}],
        },
        started_at="2026-05-27T00:00:00+00:00",
        loop_name=loop_name,
    )
    client.portal.call(store.enqueue_completed, record, None, 1, None)
    client.portal.call(store.close_session, session_id)
    return record.id


def test_payload_routes_list_detail_annotations_and_export(tmp_path: Path) -> None:
    with _make_client(tmp_path) as client:
        session_id = get_engine().create_session("route session", user_id="u1")
        payload_id = _insert_payload(client, session_id)

        response = client.get(f"/api/sessions/{session_id}/payloads", headers=_auth())
        assert response.status_code == 200
        assert response.json()[0]["id"] == payload_id
        assert response.json()[0]["message_count"] == 1

        response = client.post(
            f"/api/payloads/{payload_id}/annotations",
            headers=_auth(),
            json={
                "anchor_text": "hello",
                "comment": "check greeting",
            },
        )
        assert response.status_code == 200
        annotation_id = response.json()["id"]

        response = client.patch(
            f"/api/payloads/{payload_id}/annotations/{annotation_id}",
            headers=_auth(),
            json={"comment": "updated"},
        )
        assert response.status_code == 200
        assert response.json()["comment"] == "updated"

        response = client.get(
            f"/api/sessions/{session_id}/payloads/{payload_id}",
            headers=_auth(),
        )
        assert response.status_code == 200
        assert response.json()["annotations"][0]["comment"] == "updated"

        response = client.get(
            f"/api/sessions/{session_id}/payloads/export",
            headers=_auth(),
        )
        assert response.status_code == 200
        assert "Payload #1" in response.text
        assert "### 标注" in response.text
        assert "> 📝 **[标注 #1]** 针对原文「hello」：updated" in response.text

        response = client.delete(
            f"/api/payloads/{payload_id}/annotations/{annotation_id}",
            headers=_auth(),
        )
        assert response.status_code == 200
        assert response.json() == {"ok": True}


def test_payload_route_can_skip_body_counts_for_lightweight_refresh(tmp_path: Path) -> None:
    with _make_client(tmp_path) as client:
        session_id = get_engine().create_session("light summary", user_id="u1")
        _insert_payload(client, session_id)

        response = client.get(
            f"/api/sessions/{session_id}/payloads?include_counts=false",
            headers=_auth(),
        )

        assert response.status_code == 200
        assert response.json()[0]["message_count"] is None
        assert response.json()[0]["tools_count"] is None


def test_payload_routes_hide_other_users_sessions(tmp_path: Path) -> None:
    with _make_client(tmp_path) as client:
        session_id = get_engine().create_session("private", user_id="u1")
        _insert_payload(client, session_id)

        response = client.get(f"/api/sessions/{session_id}/payloads", headers=_auth("u2"))
        assert response.status_code == 404


def test_payload_export_uses_longer_fence_for_message_backticks(tmp_path: Path) -> None:
    with _make_client(tmp_path) as client:
        session_id = get_engine().create_session("fenced markdown", user_id="u1")
        _insert_payload(
            client,
            session_id,
            content="example:\n```python\nprint(1)\n```",
        )

        response = client.get(
            f"/api/sessions/{session_id}/payloads/export",
            headers=_auth(),
        )

        assert response.status_code == 200
        assert "### user\n\n````\nexample:\n```python\nprint(1)\n```\n````\n" in response.text
        assert response.text.count("\n````\n") == 2


def test_session_annotations_endpoint(tmp_path: Path) -> None:
    with _make_client(tmp_path) as client:
        session_id = get_engine().create_session("annotations", user_id="u1")
        first_payload_id = _insert_payload(
            client,
            session_id,
            payload_id="payload-1",
            content="first payload",
        )
        second_payload_id = _insert_payload(
            client,
            session_id,
            payload_id="payload-2",
            content="second payload",
            loop_name="agent:12345678",
        )

        second_response = client.post(
            f"/api/payloads/{second_payload_id}/annotations",
            headers=_auth(),
            json={"anchor_text": "second", "comment": "second note"},
        )
        assert second_response.status_code == 200
        first_response = client.post(
            f"/api/payloads/{first_payload_id}/annotations",
            headers=_auth(),
            json={"anchor_text": "first", "comment": "first note"},
        )
        assert first_response.status_code == 200

        response = client.get(f"/api/sessions/{session_id}/annotations", headers=_auth())

        assert response.status_code == 200
        assert response.json() == [
            {
                "id": first_response.json()["id"],
                "payload_id": first_payload_id,
                "payload_seq": 1,
                "anchor_text": "first",
                "comment": "first note",
                "created_at": first_response.json()["created_at"],
            },
            {
                "id": second_response.json()["id"],
                "payload_id": second_payload_id,
                "payload_seq": 2,
                "anchor_text": "second",
                "comment": "second note",
                "created_at": second_response.json()["created_at"],
            },
        ]
