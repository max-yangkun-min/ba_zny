from __future__ import annotations

import re
import zipfile
from io import BytesIO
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


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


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
                    "id": "app-dev.demo",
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
            "id": "app-dev.coa",
            "slug": "coa",
            "title": "COA 翼级简报系统",
            "category": {"id": "agent", "label": "含智能体"},
            "usage_steps": ["启动隔离 MySQL", "启动 Brief API"],
            "agents": ["COA 推演协作智能体"],
            "outputs": ["COA 阶段简报"],
        },
    )

    detail = templates.get_hub_template("coa")

    assert [step.title for step in detail.usage_steps] == [
        "启动隔离 MySQL",
        "启动 Brief API",
    ]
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
        "/api/app-dev/templates/software-factory/demo/download",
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
    monkeypatch.setattr(
        templates, "_hub_api_url", lambda path: f"https://hub.test{path}"
    )
    monkeypatch.setattr(templates.httpx, "Client", lambda **kwargs: client)

    with pytest.raises(HTTPException) as exc_info:
        templates.download_hub_template("demo")

    assert exc_info.value.status_code == 413
    assert stream.read_count == 2


def test_media_route_forwards_template_id_verbatim_to_hub(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """模板 id 是 BH 列表给的（当前形如 owner/slug），BA 原样转发、不推导段数。

    形状真值是 BH 的 blade_hub/software_factory/router.py；改这条测试之前先
    `curl $BLADE_HUB_URL/api/software-factory?limit=1` 看 items[0].id 是什么。
    这个形状在 #1716/#1829/#1952/#1993 来回翻了四次，每次翻错的表现都是线上
    模板封面全量 404（BH 把段数对不上的路径直接 404）。
    """
    observed: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        observed.append(str(request.url))
        return httpx.Response(
            200, content=b"png", headers={"content-type": "image/png"}
        )

    hub_client = httpx.Client(transport=httpx.MockTransport(handler))
    monkeypatch.setattr(templates.httpx, "Client", lambda **kwargs: hub_client)
    monkeypatch.setattr(templates, "_hub_base_url", lambda: "https://hub.test")
    client = _make_client(tmp_path)

    response = client.get(
        "/api/app-dev/templates/software-factory/demo/media/assets/screenshots/x.png",
        headers=_auth(),
    )

    assert response.status_code == 200
    assert observed == [
        "https://hub.test/api/software-factory/software-factory/demo"
        "/media/assets/screenshots/x.png"
    ]


def test_quote_id_keeps_slash_and_quotes_segments() -> None:
    assert templates._quote_id("software-factory/demo") == "software-factory/demo"
    assert templates._quote_id("org/a b") == "org/a%20b"
    assert templates._quote_id("plain") == "plain"


def test_starter_template_download_serves_bundled_zip_without_hub(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """默认起步骨架必须走本地打包，不能因为 Hub 不可达就跟着拉不到。

    故意把 download_hub_template 打成必挂——只要这条路由真的碰了它，测试就会炸，
    从而证明起步骨架这条路径完全不依赖 Blade Hub 是否在线。
    """

    def _must_not_call(template_id: str, headers=None):
        raise AssertionError(f"不该转发 Blade Hub：{template_id}")

    monkeypatch.setattr(app_dev_templates, "download_hub_template", _must_not_call)
    client = _make_client(tmp_path)

    response = client.get(
        f"/api/app-dev/templates/{templates.BUNDLED_STARTER_TEMPLATE_SLUG}/download",
        headers=_auth(),
    )

    assert response.status_code == 200
    assert response.headers["content-type"] == "application/zip"
    with zipfile.ZipFile(BytesIO(response.content)) as zf:
        names = zf.namelist()
        assert "package.json" in names
        assert "src/App.tsx" in names
        entrypoint = zf.read("deploy/entrypoint.sh").decode("utf-8")
        # PocketBase 默认不会从 --dir 外的项目目录加载用户迁移；发布入口必须
        # 显式指向随制品上传的 pb_migrations，否则空数据目录只会建内置表。
        assert "--dir=/app/pb_data --migrationsDir=/app/pb_migrations" in entrypoint
        # 没有顶层包装目录——跟 Hub 现在返回的结构一致，SKILL.md 里 unzip -d . 才能直接用。
        assert all(
            not n.startswith(f"{templates.BUNDLED_STARTER_TEMPLATE_SLUG}/")
            for n in names
        )


def test_starter_skill_download_url_matches_route(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """project-management Skill 里写死的起步骨架下载 URL 必须真的能路由到。

    对不上时智能体只会收到 404 并静默退化成空目录，没有任何报错。
    """
    skill = (
        Path(__file__).resolve().parents[1]
        / "host/src/blade_agent/host/solutions/builtin/app-dev/skills"
        / "project-management/SKILL.md"
    )
    matches = re.findall(r"/api/app-dev/templates/\S+/download", skill.read_text())
    assert matches, "SKILL.md 里找不到起步骨架下载 URL"

    monkeypatch.setattr(
        app_dev_templates,
        "download_hub_template",
        lambda template_id, headers=None: b"zip",
    )
    client = _make_client(tmp_path)

    for url in matches:
        assert client.get(url, headers=_auth()).status_code == 200, url
