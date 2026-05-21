from __future__ import annotations

import json
from pathlib import Path

from fastapi.testclient import TestClient

import blade_agent.server.app as app_module
from blade_agent.server.auth import UserDB
from blade_agent.server.auth_setup import init_auth
from blade_agent.server.app import create_app
from blade_agent.server.routes import frontend_config


def _make_app(tmp_path: Path, monkeypatch) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    app = create_app(workspace=workspace, skills_path=skills)
    return TestClient(app)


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
    assets_dir.mkdir(parents=True)
    (dist_dir / "index.html").write_text("<html>app</html>", encoding="utf-8")
    (assets_dir / "app.js").write_text("console.log('ok')", encoding="utf-8")

    monkeypatch.setenv("FRONTEND_DIST_DIR", str(dist_dir))
    monkeypatch.setenv("FRONTEND_CONFIG_DIR", str(tmp_path / "frontend-config"))

    client = _make_app(tmp_path, monkeypatch)

    index = client.get("/")
    assert index.status_code == 200
    assert "app" in index.text
    assert index.headers["cache-control"] == "no-cache"

    asset = client.get("/assets/app.js")
    assert asset.status_code == 200
    assert "console.log" in asset.text
    assert asset.headers["cache-control"] == "public, max-age=31536000, immutable"

    spa = client.get("/chat")
    assert spa.status_code == 200
    assert "app" in spa.text
    assert spa.headers["cache-control"] == "no-cache"

    missing_api = client.get("/api/not-found")
    assert missing_api.status_code == 404


def test_create_app_initializes_host_engine(tmp_path: Path, monkeypatch) -> None:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)

    app = create_app(workspace=workspace, skills_path=skills)

    assert app is not None


def test_create_app_resolves_default_paths_from_repo_root(monkeypatch) -> None:
    captured: dict[str, object] = {}
    repo_root = Path(__file__).resolve().parents[1]
    (repo_root / "agent_env" / "skills").mkdir(parents=True, exist_ok=True)
    (repo_root / "workspace").mkdir(parents=True, exist_ok=True)

    monkeypatch.chdir(repo_root / "web")
    monkeypatch.delenv("WORKSPACE_PATH", raising=False)
    monkeypatch.delenv("SKILLS_PATH", raising=False)
    monkeypatch.delenv("BLADE_SKILL_PATHS", raising=False)
    monkeypatch.delenv("BLADE_SKILL_DOWNLOAD_CACHE", raising=False)
    monkeypatch.setattr(
        app_module,
        "init_deps",
        lambda workspace, skill_config, **_kwargs: captured.update(
            {"workspace": workspace, "skill_config": skill_config}
        ),
    )
    init_auth(UserDB(repo_root / "workspace" / ".sessions.db"))

    app = create_app()

    assert app is not None
    assert captured["workspace"] == repo_root / "workspace"
    assert captured["skill_config"].source_paths == (repo_root / "agent_env" / "skills",)
