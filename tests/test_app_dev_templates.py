from __future__ import annotations

from pathlib import Path

import httpx
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_user_db
from blade_agent.server.routes import _app_dev_templates as templates
from blade_agent.server.routes import app_dev_templates


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir()
    skills.mkdir()
    return TestClient(create_app(workspace=workspace, skills_path=skills))


def _auth() -> dict[str, str]:
    user_db = get_user_db()
    if user_db.get_by_id("u1") is None:
        user_db.ensure_casdoor_user("u1", "user-u1")
    token = get_current_auth_harness().issue_token(
        sub="u1",
        preferred_username="user-u1",
    )
    return {"Authorization": f"Bearer {token}"}


def test_template_media_path_rejects_escape() -> None:
    with pytest.raises(HTTPException) as exc_info:
        templates._safe_zip_parts("demo-main/../secret.txt")

    assert exc_info.value.status_code == 400


def test_list_hub_templates_normalizes_blade_hub_templates_field(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        templates,
        "_hub_get_json",
        lambda path, params, headers=None: {
            "templates": [
                {
                    "id": "featured/demo",
                    "owner": "featured",
                    "slug": "demo",
                    "title": "演示模板",
                    "summary": "快速开始",
                    "category": {"id": "demo", "label": "演示"},
                    "badge": {"text": None, "color": None},
                }
            ],
            "total": 1,
            "offset": 0,
            "limit": 100,
        },
    )

    result = templates.list_hub_templates(0, 100)

    assert result.items[0].slug == "demo"
    assert result.total == 1


def test_get_hub_template_accepts_plain_string_lists(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Many manifests write usage_steps / outputs as bare strings; keep the detail."""
    monkeypatch.setattr(
        templates,
        "_hub_get_json",
        lambda path, params=None, headers=None: {
            "id": "featured/coa",
            "owner": "featured",
            "slug": "coa",
            "title": "COA 翼级简报系统",
            "category": {"id": "agent", "label": "含智能体"},
            "usage_steps": ["启动隔离 MySQL", "启动 Brief API"],
            "agents": ["COA 推演协作智能体"],
            "outputs": ["COA 阶段简报"],
        },
    )

    detail = templates.get_hub_template("featured/coa")

    assert [step.title for step in detail.usage_steps] == ["启动隔离 MySQL", "启动 Brief API"]
    assert [agent.name for agent in detail.agents] == ["COA 推演协作智能体"]
    assert [output.name for output in detail.outputs] == ["COA 阶段简报"]


def test_app_dev_template_routes_proxy_list_and_download(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    observed: list[tuple[int, int]] = []

    def fake_list(offset: int, limit: int, headers=None):
        observed.append((offset, limit))
        return templates.SoftwareFactoryTemplateListResponse(
            items=[],
            total=0,
            offset=offset,
            limit=limit,
        )

    monkeypatch.setattr(app_dev_templates, "list_hub_templates", fake_list)
    monkeypatch.setattr(
        app_dev_templates,
        "download_hub_template",
        lambda template_id, headers=None: b"zip",
    )
    client = _make_client(tmp_path)

    list_response = client.get(
        "/api/app-dev/templates?offset=-1&limit=999",
        headers=_auth(),
    )
    assert list_response.status_code == 200
    assert observed == [(0, 100)]

    download_response = client.get(
        "/api/app-dev/templates/featured/demo/download",
        headers=_auth(),
    )
    assert download_response.status_code == 200
    assert download_response.content == b"zip"
    assert download_response.headers["content-type"] == "application/zip"


class _TrackingStream(httpx.SyncByteStream):
    def __init__(self, chunks: list[bytes]) -> None:
        self.chunks = chunks
        self.read_count = 0

    def __iter__(self):
        for chunk in self.chunks:
            self.read_count += 1
            yield chunk


def test_download_hub_template_stops_streaming_at_size_limit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    stream = _TrackingStream([b"1234", b"5678", b"must-not-be-read"])
    transport = httpx.MockTransport(
        lambda request: httpx.Response(200, stream=stream, request=request)
    )
    client = httpx.Client(transport=transport)

    monkeypatch.setattr(templates, "MAX_TEMPLATE_ZIP_SIZE", 5)
    monkeypatch.setattr(templates, "_hub_api_url", lambda path: f"https://hub.test{path}")
    monkeypatch.setattr(templates.httpx, "Client", lambda **kwargs: client)

    with pytest.raises(HTTPException) as exc_info:
        templates.download_hub_template("featured/demo")

    assert exc_info.value.status_code == 413
    assert stream.read_count == 2
