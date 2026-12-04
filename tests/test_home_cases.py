import io
import json
import threading
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

from blade_agent.server import deps
from blade_agent.server.auth import PLATFORM_USER_ID, AuthenticatedUser, UserDB
from blade_agent.server.routes import home_cases

ADMIN = AuthenticatedUser(user_id="alice", username="Alice", avatar_url=None)


class SourceRunner:
    def __init__(self, workspace):
        self.root = workspace / "session-assets" / "home-cases"

    def request_sync(self, operation, body):
        assert operation == "case-source"
        assert body["user_id"] == "alice"
        files = []
        if body.get("files"):
            folder = self.root / body["snapshot_id"]
            folder.mkdir(parents=True)
            (folder / "0").write_text("sample deliverable", encoding="utf-8")
            files.append({"name": "output.md"})
        return {
            "files": files,
            "skills": ["org/review"],
            "events": [
                {"role": "user", "content": "请使用 org/report skill 完成任务\n写报告"},
                {"role": "assistant", "content": "报告 <system-reminder>hide-this</system-reminder>"},
            ],
        }


def make_app(db, workspace, runner=None):
    app = FastAPI()
    app.include_router(home_cases.router)
    app.dependency_overrides[deps.get_user_db] = lambda: db
    app.dependency_overrides[deps.get_engine] = lambda: SimpleNamespace(
        session_manager=SimpleNamespace(workspace=workspace),
    )
    app.dependency_overrides[deps.get_runner_internal_client] = lambda: runner or SourceRunner(workspace)
    app.dependency_overrides[home_cases._require_admin] = lambda: ADMIN
    app.dependency_overrides[deps.get_current_user_id] = lambda: "viewer"
    app.dependency_overrides[deps.get_current_user_id_with_query_token] = lambda: "viewer"
    return app


def test_create_read_and_cover_validation(user_db, tmp_path):
    app = make_app(user_db, tmp_path)
    with TestClient(app) as client:
        source = client.get("/api/admin/home/cases/sessions/owned").json()
        assert "events" not in source
        assert source["skills"] == ["org/report", "org/review"]
        assert source["prompt"] == "写报告"
        response = client.post("/api/admin/cases", json={
            "session_id": "owned", "name": "报告", "prompt": source["prompt"],
            "skills": source["skills"], "files": ["output.md"],
        })
        assert response.status_code == 200, response.text
        item = response.json()
        case_id = item["id"]
        assert "snapshot" not in item
        urls = f"/api/home/cases/{case_id}"
        assert client.get("/api/home/cases", params=[("ids", "missing"), ("ids", case_id)]).json() == [item]
        assert client.get(urls).json()["events"] == [
            {"role": "user", "content": "写报告"}, {"role": "assistant", "content": "报告"},
        ]
        result = client.get(f"{urls}/files/0")
        assert result.text == "sample deliverable"
        assert result.headers["content-security-policy"].startswith("sandbox;")
        assert client.get(f"{urls}/files/1").status_code == 404
        cover = f"/api/admin/cases/{case_id}/cover"
        assert client.put(cover, files={"file": ("fake.png", b"bad", "image/png")}).status_code == 422
        assert client.put(cover, files={"file": ("huge.png", b"0" * (5 * 1024 * 1024 + 1), "image/png")}).status_code == 413
        image = io.BytesIO()
        Image.new("RGB", (2, 2)).save(image, format="PNG")
        saved = client.put(cover, files={"file": ("cover.png", image.getvalue(), "image/png")})
        assert saved.status_code == 200, saved.text
        assert client.get(saved.json()["cover_url"]).content == image.getvalue()


def test_reads_legacy_snapshot_and_skill_order(user_db, tmp_path):
    folder = SourceRunner(tmp_path).root / "old-snapshot"
    folder.mkdir(parents=True)
    (folder / "snapshot.json").write_text(json.dumps({
        "events": [{"role": "user", "content": "请使用 org/report skill 完成任务\n写报告"}],
        "skills": ["org/report"], "files": [],
    }), encoding="utf-8")
    cases = [
        {"id": f"old-{index}", "snapshot": "old-snapshot", "name": f"案例 {index}",
         "description": "", "prompt": "写报告", "has_process": True, "file_count": 0}
        for index in range(4)
    ]
    user_db.set_preference(PLATFORM_USER_ID, home_cases.LEGACY_KEY, json.dumps(cases))
    with TestClient(make_app(user_db, tmp_path)) as client:
        assert [x["id"] for x in client.get("/api/skill-cases?skill=org%2Freport").json()] == ["old-0", "old-1", "old-2"]
        assert client.get("/api/home/cases/old-0").json()["events"] == [{"role": "user", "content": "写报告"}]
        response = client.put("/api/admin/cases/order", json={"ids": [item["id"] for item in reversed(cases)]})
        assert response.status_code == 200, response.text
        assert [x["id"] for x in client.get("/api/skill-cases?skill=org%2Freport").json()] == ["old-3", "old-2", "old-1"]
    assert user_db.get_preference(PLATFORM_USER_ID, home_cases.KEY) is not None
    assert user_db.get_preference(PLATFORM_USER_ID, home_cases.LEGACY_KEY) == json.dumps(cases)


def test_concurrent_first_registration_keeps_both_snapshots(user_db, tmp_path, monkeypatch):
    barrier = threading.Barrier(2)
    local = threading.local()
    real_get = user_db.get_preference

    def simultaneous_read(user_id, key):
        result = real_get(user_id, key)
        if key == home_cases.KEY and not getattr(local, "ready", False):
            local.ready = True
            barrier.wait(timeout=10)
        return result

    monkeypatch.setattr(user_db, "get_preference", simultaneous_read)

    def register(name):
        with TestClient(make_app(user_db, tmp_path)) as client:
            return client.post("/api/admin/cases", json={
                "session_id": "owned", "name": name, "prompt": "写报告", "files": ["output.md"],
            })

    with ThreadPoolExecutor(2) as pool:
        responses = list(pool.map(register, ["一号", "二号"]))
    catalog = json.loads(real_get(PLATFORM_USER_ID, home_cases.KEY))
    assert {item["name"] for item in catalog["cases"]} == {"一号", "二号"}
    for response in responses:
        assert response.status_code == 200, response.text
        snapshot = SourceRunner(tmp_path).root / response.json()["id"]
        assert (snapshot / "snapshot.json").is_file()
        assert (snapshot / "0").read_text(encoding="utf-8") == "sample deliverable"


def test_non_admin_cannot_list_admin_cases(user_db: UserDB, tmp_path):
    app = make_app(user_db, tmp_path)
    del app.dependency_overrides[home_cases._require_admin]
    app.dependency_overrides[deps.get_current_auth] = lambda: AuthenticatedUser(
        user_id="viewer", username="Viewer", avatar_url=None, via_api_key=True,
    )
    with TestClient(app) as client:
        assert client.get("/api/admin/cases").status_code == 403
