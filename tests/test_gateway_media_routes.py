"""Exercise registered media HTTP routes against an actual local Gateway transport."""

import http.server
import json
import threading
from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI

from blade_agent.server.routes import media


@pytest.mark.asyncio
@pytest.mark.parametrize("through_proxy", [False, True], ids=["direct", "proxy"])
async def test_media_routes_use_each_users_pat_and_query_without_resubmitting(
    monkeypatch, through_proxy,
):
    calls = []

    class Gateway(http.server.BaseHTTPRequestHandler):
        def handle_request(self):
            raw = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            body = json.loads(raw) if raw else {}
            token = self.headers.get("Authorization")
            calls.append((self.command, self.path, token))
            if body.get("prompt") == "unknown":
                self.send_response(502)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(
                    json.dumps(
                        {
                            "id": "accepted-unknown",
                            "error": {"message": "private provider diagnostic"},
                        }
                    ).encode()
                )
                return
            if self.path.endswith("/videos/generations"):
                payload = {
                    "id": "task-alice",
                    "status": "submitted",
                    "query": {"suggested_interval_seconds": 30},
                }
            elif "/videos/generations/" in self.path:
                if token != "Bearer alice-pat":
                    self.send_response(404)
                    self.end_headers()
                    return
                payload = {"id": "task-alice", "status": "running"}
            else:
                payload = {
                    "data": [
                        {"id": "configured-video", "kind": "video"},
                        {"id": "chat", "kind": "llm"},
                    ]
                }
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(payload).encode())

        do_GET = handle_request
        do_POST = handle_request

        def log_message(self, *args):
            pass

    gateway = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Gateway)
    thread = threading.Thread(
        target=gateway.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
    )
    thread.start()
    for key in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"):
        monkeypatch.delenv(key, raising=False)
    gateway_url = f"http://127.0.0.1:{gateway.server_port}"
    if through_proxy:
        monkeypatch.setenv("HTTP_PROXY", gateway_url)
        monkeypatch.setenv("NO_PROXY", "")
        gateway_url = "http://127.0.0.1:1"  # Only the separate proxy can serve this URL.
    else:
        monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    provider = SimpleNamespace(
        enabled=True,
        auth_mode="current_user",
        service_config=SimpleNamespace(
            base_url=gateway_url + "/v1"
        ),
    )
    monkeypatch.setattr(
        media.deps,
        "get_runtime_model_config_store",
        lambda: SimpleNamespace(
            load_settings=lambda _: SimpleNamespace(get_provider=lambda: provider)
        ),
    )
    monkeypatch.setattr(media.deps, "get_startup_model_config", lambda: None)
    monkeypatch.setattr(media.deps, "get_user_model_pat", lambda user: user + "-pat")
    app = FastAPI()
    app.include_router(media.router)
    app.dependency_overrides[media.deps.get_current_user_id] = lambda: "alice"
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://ba", trust_env=False
        ) as client:
            assert (await client.get("/api/media/models")).json() == {
                "data": [{"id": "configured-video", "kind": "video"}]
            }
            submitted = await client.post(
                "/api/media/videos",
                json={"model": "configured-video", "prompt": "test"},
            )
            assert submitted.status_code == 200, submitted.text
            assert submitted.json()["id"] == "task-alice"
            uncertain = await client.post(
                "/api/media/videos",
                json={"model": "configured-video", "prompt": "unknown"},
            )
            assert uncertain.status_code == 502
            assert uncertain.json()["id"] == "accepted-unknown"
            assert uncertain.json()["recovery"] == {
                "tool": "platform:media/video_query",
                "arguments": {"task_id": "accepted-unknown"},
            }
            assert "private provider" not in uncertain.text
            assert (await client.get("/api/media/videos/task-alice")).json()[
                "status"
            ] == "running"
            app.dependency_overrides[media.deps.get_current_user_id] = lambda: "bob"
            assert (await client.get("/api/media/videos/task-alice")).status_code == 404
            assert (
                await client.post(
                    "/api/media/videos",
                    json={"model": "x", "prompt": "x", "user_id": "alice"},
                )
            ).status_code == 422
        if through_proxy:
            assert all(path.startswith(gateway_url) for _, path, _ in calls)
            calls = [(method, path.removeprefix(gateway_url), token) for method, path, token in calls]
        assert calls == [
            ("GET", "/v1/models", "Bearer alice-pat"),
            ("POST", "/v1/videos/generations", "Bearer alice-pat"),
            ("POST", "/v1/videos/generations", "Bearer alice-pat"),
            ("GET", "/v1/videos/generations/task-alice", "Bearer alice-pat"),
            ("GET", "/v1/videos/generations/task-alice", "Bearer bob-pat"),
        ]
    finally:
        gateway.shutdown()
        gateway.server_close()
        thread.join(timeout=2)
