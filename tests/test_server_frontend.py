from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import blade_agent.host.service_endpoints as endpoints_module
import blade_agent.server.app as app_module
from blade_agent.server.auth import UserDB
from blade_agent.server.auth_setup import init_auth
from blade_agent.server.app import create_app
from blade_agent.server.routes import frontend_config, go_schema
from blade_agent.server.deps import get_current_user_id


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


def _make_app(tmp_path: Path, monkeypatch) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    app = create_app(workspace=workspace)
    return TestClient(app)


def test_go_migrated_routes_remain_in_openapi(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv("BLADE_PUBLIC_SHARING", "true")

    with _make_app(tmp_path, monkeypatch) as client:
        paths = client.get("/openapi.json").json()["paths"]

    queries = {
        "/api/sessions": "SessionQueryPage",
        "/api/sessions/{session_id}": "SessionQueryDetail",
        "/api/sessions/{session_id}/messages": None,
        "/api/sessions/{session_id}/turns": "SessionQueryTurnsPage",
        "/api/sessions/{session_id}/history": "SessionQueryHistory",
        "/api/sessions/{session_id}/turn-index": "SessionTurnIndex",
        "/api/sessions/{session_id}/turn-commands": None,
        "/api/search": "GlobalSearchResult",
    }
    for path, model in queries.items():
        operation = paths[path]["get"]
        schema = operation["responses"]["200"]["content"]["application/json"]["schema"]
        if model is not None:
            assert schema["$ref"].endswith("/" + model)
        else:
            assert schema["type"] == "array"

    parameters = {p["name"]: p for p in paths["/api/sessions/{session_id}/turns"]["get"]["parameters"]}
    assert parameters["limit"]["schema"] == {
        "type": "integer", "minimum": 1, "maximum": 100, "default": 40, "title": "Limit",
    }
    assert {"before", "from_entry_id", "session_id"} <= parameters.keys()
    list_parameters = {p["name"] for p in paths["/api/sessions"]["get"]["parameters"]}
    assert list_parameters == {"limit", "offset", "solution_id", "solution_registry_id", "chat_group_id", "q"}
    search_parameters = {p["name"]: p for p in paths["/api/search"]["get"]["parameters"]}
    assert search_parameters["q"]["required"] is True
    assert search_parameters["limit"]["schema"]["default"] == 50

    stub_app = FastAPI()
    stub_app.include_router(go_schema.router)
    stub_app.include_router(go_schema.search_router)
    stub_app.dependency_overrides[get_current_user_id] = lambda: "user-1"
    with TestClient(stub_app) as stub_client:
        for path in queries:
            response = stub_client.get(path.replace("{session_id}", "s1"), params={"q": "ab"})
            assert response.status_code == 404, (path, response.text)

    # Existing Go parity fixtures exercise the published response declarations.
    fixtures = Path(__file__).resolve().parents[1] / "ba/internal/server/testdata"
    for page in json.loads((fixtures / "turns_locate.json").read_text()).values():
        assert go_schema.SessionQueryTurnsPage.model_validate(page).model_dump(exclude_unset=True) == page
    for case in json.loads((fixtures / "session_list_search.json").read_text()):
        assert go_schema.SessionQueryPage.model_validate(case["expected_response"]).model_dump(exclude_unset=True) == case["expected_response"]

    expected = {
        ("/api/sessions/{session_id}/ls", "get"),
        ("/api/sessions/{session_id}/ls/", "get"),
        ("/api/sessions/{session_id}/ls/{workspace_path}", "get"),
        ("/api/sessions/{session_id}/upload", "post"),
        ("/api/sessions/{session_id}/upload/", "post"),
        ("/api/sessions/{session_id}/upload/{workspace_path}", "post"),
        ("/api/sessions/{session_id}/files/{file_path}", "get"),
        ("/api/sessions/{session_id}/files/{file_path}", "put"),
        ("/api/sessions/{session_id}/files/{file_path}", "delete"),
        ("/api/sessions/{session_id}/files/{file_path}/rename", "post"),
        ("/api/sessions/{session_id}/files/{file_path}/copy", "post"),
        ("/api/sessions/{session_id}/serve/{file_path}", "get"),
        ("/api/sessions/{session_id}/share-file", "post"),
        ("/api/sessions/{session_id}/download-dir/{workspace_path}", "get"),
        ("/api/sessions/{session_id}/export", "get"),
        ("/api/sessions/{session_id}/checkpoints", "get"),
        ("/api/sessions/{session_id}/share", "post"),
        ("/api/sessions/{session_id}/share/{token}", "delete"),
        ("/api/share/{token}", "get"),
        ("/api/user/preferences", "get"),
        ("/api/user/preferences/{key}", "get"),
        ("/api/user/preferences/{key}", "put"),
        ("/api/users/me/preferences/sandbox.persistent_default", "get"),
        ("/api/users/me/preferences/sandbox.persistent_default", "put"),
        ("/api/user/env-buckets", "get"),
        ("/api/user/env-buckets/{bucket}", "get"),
        ("/api/user/env-buckets/{bucket}", "put"),
        ("/api/user/env-buckets/{bucket}", "delete"),
        ("/api/users/me/config/{key}", "get"),
        ("/api/config/public", "get"),
        ("/api/config/public/assets/{key}", "get"),
    }
    assert {(path, method) for path, item in paths.items() for method in item} >= expected

    operation = paths["/api/config/public/assets/{key}"]["get"]
    version = next(
        parameter for parameter in operation["parameters"] if parameter["name"] == "v"
    )
    assert version["in"] == "query"
    assert version["required"] is False
    version_string = next(
        item for item in version["schema"]["anyOf"] if item.get("type") == "string"
    )
    assert version_string["maxLength"] == 128
    assert operation["responses"]["200"]["content"]["application/octet-stream"][
        "schema"
    ] == {
        "type": "string",
        "format": "binary",
    }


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
