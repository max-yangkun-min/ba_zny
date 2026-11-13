from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import blade_agent.host.service_endpoints as endpoints_module
import blade_agent.server.app as app_module
from blade_agent.server.auth import UserDB
from blade_agent.server.auth_setup import init_auth
from blade_agent.server.app import create_app
from blade_agent.server.routes import frontend_config, go_schema


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


def _make_app(tmp_path: Path, monkeypatch) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    app = create_app(workspace=workspace)
    return TestClient(app)


def test_python_no_longer_publishes_its_own_openapi_document(tmp_path: Path, monkeypatch) -> None:
    """`/openapi.json` 改由 Go 网关在请求时生成（#4443）。

    FastAPI 自动生成的文档只覆盖 Python 路由，Go 已接管的那一半完全不在里面。
    现在 Go 合并两侧路由表并遵守 `BLADE_PUBLIC_SHARING` 这类启动期开关，所以
    Python 侧把 `openapi_url` 关掉了——否则直连 uvicorn 会拿到一份只覆盖一半的
    旧文档，看起来还是好的。
    """
    monkeypatch.setenv("FRONTEND_CONFIG_DIR", str(tmp_path / "frontend-config"))

    with _make_app(tmp_path, monkeypatch) as client:
        assert client.get("/openapi.json").status_code == 404


def test_go_response_declarations_validate_against_the_parity_fixtures() -> None:
    """Go 路由的响应类型由 `go_schema` 声明，跟着 fixture 一起校验。

    这份文档不再从它生成，但它仍是 Python 侧唯一声明 Go 响应形状的地方，
    用来钉住两侧字段一致。
    """
    fixtures = Path(__file__).resolve().parents[1] / "ba/internal/server/testdata"
    for page in json.loads((fixtures / "turns_locate.json").read_text()).values():
        assert go_schema.SessionQueryTurnsPage.model_validate(page).model_dump(exclude_unset=True) == page
    for case in json.loads((fixtures / "session_list_search.json").read_text()):
        assert (
            go_schema.SessionQueryPage.model_validate(case["expected_response"]).model_dump(
                exclude_unset=True
            )
            == case["expected_response"]
        )
def test_frontend_config_crud_persists(tmp_path: Path, monkeypatch) -> None:
    config_dir = tmp_path / "frontend-config"
    monkeypatch.setenv("FRONTEND_CONFIG_DIR", str(config_dir))

    client = _make_app(tmp_path, monkeypatch)

    missing = client.get("/frontend_config/settings.json")
    assert missing.status_code == 404

    payload = {
        "backendUrl": "https://api.example.com",
        "browserUrl": "https://example.com/dashboard",
    }
    created = client.put("/frontend_config/settings.json", content=json.dumps(payload))
    assert created.status_code == 201

    fetched = client.get("/frontend_config/settings.json")
    assert fetched.status_code == 200
    assert fetched.json() == payload

    recreated_client = _make_app(tmp_path, monkeypatch)
    persisted = recreated_client.get("/frontend_config/settings.json")
    assert persisted.status_code == 200
    assert persisted.json() == payload

    deleted = recreated_client.delete("/frontend_config/settings.json")
    assert deleted.status_code == 204
    assert recreated_client.get("/frontend_config/settings.json").status_code == 404


def test_frontend_config_rejects_path_traversal(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("FRONTEND_CONFIG_DIR", str(tmp_path / "frontend-config"))

    client = _make_app(tmp_path, monkeypatch)

    response = client.put("/frontend_config/%2E%2E/outside.txt", content="nope")
    assert response.status_code == 400

    root_alias = client.delete("/frontend_config/a/%2E%2E")
    assert root_alias.status_code == 400


def test_frontend_config_rejects_empty_paths(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("FRONTEND_CONFIG_DIR", str(tmp_path / "frontend-config"))

    client = _make_app(tmp_path, monkeypatch)
    client.put("/frontend_config/settings.json", content='{"ok":true}')

    delete_response = client.delete("/frontend_config/")
    assert delete_response.status_code == 400

    put_response = client.put("/frontend_config/", content="nope")
    assert put_response.status_code == 400

    fetched = client.get("/frontend_config/settings.json")
    assert fetched.status_code == 200
    assert fetched.json() == {"ok": True}


def test_frontend_config_rejects_oversized_payload(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("FRONTEND_CONFIG_DIR", str(tmp_path / "frontend-config"))
    monkeypatch.setattr(frontend_config, "_MAX_UPLOAD_BYTES", 8)

    client = _make_app(tmp_path, monkeypatch)

    created = client.put("/frontend_config/settings.json", content="small")
    assert created.status_code == 201

    oversized = client.put("/frontend_config/settings.json", content="too-large")
    assert oversized.status_code == 413

    fetched = client.get("/frontend_config/settings.json")
    assert fetched.status_code == 200
    assert fetched.text == "small"


def test_frontend_config_rejects_directory_target_put(
    tmp_path: Path, monkeypatch
) -> None:
    monkeypatch.setenv("FRONTEND_CONFIG_DIR", str(tmp_path / "frontend-config"))

    client = _make_app(tmp_path, monkeypatch)

    created = client.put("/frontend_config/foo/bar.json", content='{"ok":true}')
    assert created.status_code == 201

    directory_put = client.put("/frontend_config/foo", content="nope")
    assert directory_put.status_code == 409

    fetched = client.get("/frontend_config/foo/bar.json")
    assert fetched.status_code == 200
    assert fetched.json() == {"ok": True}


def test_frontend_config_rejects_nested_path_under_file(
    tmp_path: Path, monkeypatch
) -> None:
    monkeypatch.setenv("FRONTEND_CONFIG_DIR", str(tmp_path / "frontend-config"))

    client = _make_app(tmp_path, monkeypatch)

    created = client.put("/frontend_config/foo", content="root-file")
    assert created.status_code == 201

    nested_put = client.put("/frontend_config/foo/bar/baz.json", content='{"ok":true}')
    assert nested_put.status_code == 409
    assert nested_put.json() == {"detail": "Parent path is not a directory"}

    fetched = client.get("/frontend_config/foo")
    assert fetched.status_code == 200
    assert fetched.text == "root-file"


def test_frontend_dist_serves_assets_and_spa_fallback(
    tmp_path: Path, monkeypatch
) -> None:
    dist_dir = tmp_path / "dist"
    assets_dir = dist_dir / "assets"
    fonts_dir = dist_dir / "fonts"
    assets_dir.mkdir(parents=True)
    fonts_dir.mkdir(parents=True)
    (dist_dir / "index.html").write_text("<html>app</html>", encoding="utf-8")
    (assets_dir / "app.js").write_text("console.log('ok')", encoding="utf-8")
    (fonts_dir / "app.woff2").write_bytes(b"fake-font")

    monkeypatch.setenv("FRONTEND_DIST_DIR", str(dist_dir))
    monkeypatch.setenv("FRONTEND_CONFIG_DIR", str(tmp_path / "frontend-config"))

    client = _make_app(tmp_path, monkeypatch)

    index = client.get("/")
    assert index.status_code == 200
    assert "app" in index.text
    assert index.headers["cache-control"] == "no-store"

    asset = client.get("/assets/app.js")
    assert asset.status_code == 200
    assert "console.log" in asset.text
    assert asset.headers["cache-control"] == "public, max-age=31536000, immutable"

    font = client.get("/fonts/app.woff2")
    assert font.status_code == 200
    assert font.headers["cache-control"] == "public, max-age=3600"

    direct_html = client.get("/index.html")
    assert direct_html.status_code == 200
    assert direct_html.headers["cache-control"] == "no-store"

    spa = client.get("/chat")
    assert spa.status_code == 200
    assert "app" in spa.text
    assert spa.headers["cache-control"] == "no-store"

    head = client.head("/chat")
    assert head.status_code == 200
    assert head.headers["cache-control"] == "no-store"
    assert head.content == b""

    missing_api = client.get("/api/not-found")
    assert missing_api.status_code == 404

    proxied = client.get("/proxy/session-1/3000/index.html")
    assert proxied.status_code == 404
    proxied_root = client.get("/proxy/session-1/3000/")
    assert proxied_root.status_code == 404


def test_frontend_dist_conditional_requests_return_304(
    tmp_path: Path, monkeypatch
) -> None:
    dist_dir = tmp_path / "dist"
    dist_dir.mkdir(parents=True)
    (dist_dir / "index.html").write_text("<html>app</html>", encoding="utf-8")

    monkeypatch.setenv("FRONTEND_DIST_DIR", str(dist_dir))
    monkeypatch.setenv("FRONTEND_CONFIG_DIR", str(tmp_path / "frontend-config"))

    client = _make_app(tmp_path, monkeypatch)

    first = client.get("/")
    assert first.status_code == 200
    etag = first.headers["etag"]

    revalidated = client.get("/", headers={"If-None-Match": etag})
    assert revalidated.status_code == 304
    assert revalidated.headers["cache-control"] == "no-store"
    assert not revalidated.content


def test_public_endpoints_are_served_from_explicit_file(
    tmp_path: Path, monkeypatch
) -> None:
    endpoints_path = tmp_path / "endpoints.json"
    endpoints_path.write_text(
        json.dumps(
            {
                "services": {
                    "os": "http://192.168.130.22",
                    "hub": "https://example.com/hub/",
                }
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setattr(endpoints_module, "DEFAULT_PUBLIC_ENDPOINTS_PATH", endpoints_path)

    client = _make_app(tmp_path, monkeypatch)
    response = client.get("/config.json")

    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    assert response.json() == {
        "services": {
            "os": "http://192.168.130.22",
            "hub": "https://example.com/hub",
        }
    }

    endpoints_path.write_text('{"services":{"hub":"file:///tmp"}}', encoding="utf-8")
    invalid = client.get("/config.json")
    assert invalid.status_code == 500
    assert invalid.headers["cache-control"] == "no-store"
    assert "公开端点配置无效" in invalid.json()["detail"]


def test_invalid_public_endpoints_fail_during_startup(
    tmp_path: Path, monkeypatch
) -> None:
    endpoints_path = tmp_path / "endpoints.json"
    endpoints_path.write_text('{"services":{"hub":"file:///tmp"}}', encoding="utf-8")
    monkeypatch.setattr(endpoints_module, "DEFAULT_PUBLIC_ENDPOINTS_PATH", endpoints_path)

    with pytest.raises(RuntimeError, match="完整的 HTTP"):
        _make_app(tmp_path, monkeypatch)


def test_production_startup_requires_public_endpoints_file(
    tmp_path: Path, monkeypatch
) -> None:
    monkeypatch.setenv("BLADE_ENV", "production")
    monkeypatch.setattr(
        endpoints_module,
        "DEFAULT_PUBLIC_ENDPOINTS_PATH",
        tmp_path / "missing-endpoints.json",
    )

    with pytest.raises(RuntimeError, match="生产环境缺少公开端点配置文件"):
        _make_app(tmp_path, monkeypatch)


def test_large_responses_are_gzip_compressed(tmp_path: Path, monkeypatch) -> None:
    dist_dir = tmp_path / "dist"
    assets_dir = dist_dir / "assets"
    assets_dir.mkdir(parents=True)
    (dist_dir / "index.html").write_text("<html>app</html>", encoding="utf-8")
    (assets_dir / "big.js").write_text("console.log('x');\n" * 500, encoding="utf-8")

    monkeypatch.setenv("FRONTEND_DIST_DIR", str(dist_dir))
    monkeypatch.setenv("FRONTEND_CONFIG_DIR", str(tmp_path / "frontend-config"))

    client = _make_app(tmp_path, monkeypatch)

    compressed = client.get("/assets/big.js", headers={"Accept-Encoding": "gzip"})
    assert compressed.status_code == 200
    assert compressed.headers["content-encoding"] == "gzip"

    identity = client.get("/assets/big.js", headers={"Accept-Encoding": "identity"})
    assert identity.status_code == 200
    assert "content-encoding" not in identity.headers

    ranged = client.get(
        "/assets/big.js",
        headers={"Accept-Encoding": "gzip", "Range": "bytes=0-2047"},
    )
    assert ranged.status_code == 206
    assert "content-encoding" not in ranged.headers
    assert ranged.headers["content-range"].startswith("bytes 0-2047/")
    assert len(ranged.content) == 2048


def test_swagger_assets_stay_available_without_nginx(tmp_path: Path, monkeypatch) -> None:
    """`/docs` 引用的 js/css 必须有个来源。

    生产由 nginx 用 alias 直接读盘（更快、不占 uvicorn），但本地 `ba serve
    --dev-fallback` 前面没有 nginx，Go 的 SPA 兜底又排除了 `/static`。Python
    这条 mount 是开发环境唯一的来源，删掉它 Swagger 页面会静默变成白屏。
    """
    monkeypatch.setenv("FRONTEND_CONFIG_DIR", str(tmp_path / "frontend-config"))

    client = _make_app(tmp_path, monkeypatch)

    response = client.get("/static/swagger-ui/swagger-ui.css")
    assert response.status_code == 200
    assert response.headers["cache-control"] == "public, max-age=86400"


def test_create_app_resolves_default_paths_from_repo_root(monkeypatch) -> None:
    captured: dict[str, object] = {}
    init_deps = app_module.init_deps

    def capture_init_deps(workspace, **kwargs) -> None:
        captured.update({"workspace": workspace})
        init_deps(workspace, **kwargs)

    repo_root = Path(__file__).resolve().parents[1]
    (repo_root / "workspace").mkdir(parents=True, exist_ok=True)

    monkeypatch.chdir(repo_root / "web")
    monkeypatch.delenv("WORKSPACE_PATH", raising=False)
    monkeypatch.delenv("SKILLS_PATH", raising=False)
    monkeypatch.delenv("BLADE_SKILL_PATHS", raising=False)
    monkeypatch.delenv("BLADE_SKILL_DOWNLOAD_CACHE", raising=False)
    monkeypatch.setattr(
        app_module,
        "init_deps",
        capture_init_deps,
    )
    init_auth(UserDB(repo_root / "workspace" / ".sessions.db"))

    app = create_app()

    assert app is not None
    assert captured["workspace"] == repo_root / "workspace"


def test_capabilities_route_stays_in_python_after_config_cutover():
    """/api/config and /api/config/models moved to Go, but the SDK still calls
    /api/config/capabilities through Python."""
    from blade_agent.server.routes import config

    paths = {route.path for route in config.router.routes}
    assert "/api/config/capabilities" in paths
    assert "/api/config" not in paths
    assert "/api/config/models" not in paths


def test_go_session_detail_history_busy_is_optional() -> None:
    schema = go_schema.SessionQueryDetail.model_json_schema()
    assert "history_busy" not in schema["required"]
    assert {"type": "boolean"} in schema["properties"]["history_busy"]["anyOf"]
