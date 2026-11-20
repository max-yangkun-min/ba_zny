"""Real runner attempts reach the private debug store and retained metrics."""
from __future__ import annotations

import asyncio
import base64
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import socket
import subprocess
from types import SimpleNamespace

from fastapi import FastAPI
import httpx
import pytest
import sqlalchemy as sa
import uvicorn

from blade_agent.host.db_models import LlmCallMetric, LlmPayload
from blade_agent.host.sessions import PayloadLogStore, SessionManager
from blade_agent.server import deps, service_auth
from blade_agent.server.routes import internal_runner, payload_logs
from tests._helpers.history import bind_offline_history
from tests._helpers.payloads import go_payload_store, go_payload_url  # noqa: F401


pytestmark = [pytest.mark.process, pytest.mark.asyncio, pytest.mark.usefixtures("go_payload_store")]


@pytest.fixture(scope="module")
def payload_binary(tmp_path_factory):
    target = tmp_path_factory.mktemp("payload-go") / "loop.test"
    result = subprocess.run(["go", "test", "-c", "-o", str(target), "./internal/runner/loop"],
                            cwd=Path(__file__).parents[1] / "ba", capture_output=True, text=True, timeout=120)
    assert result.returncode == 0, result.stderr
    return target


async def test_runner_attempts_are_readable_in_debug_and_metrics(tmp_path, monkeypatch, payload_binary, go_payload_url):  # noqa: F811
    manager = SessionManager(tmp_path / "workspace")
    bind_offline_history(manager)
    manager.create_session("s1", "payload fixture", user_id="alice")
    manager.history_store("s1").append({"kind": "message", "id": "user-1", "message": {"role": "user", "content": "start"}})
    store = PayloadLogStore.for_workspace(manager.workspace)
    engine = SimpleNamespace(get_session=manager.index.get, _payload_log_store=store,
                             _resolve_session_user_id=lambda sid: manager.index.get(sid).user_id)
    monkeypatch.setattr(deps, "_engine", engine)
    service_auth.configure(manager.workspace)
    service_auth._load_or_create_key()
    app = FastAPI()
    app.include_router(internal_runner.router)
    app.include_router(payload_logs.router)
    app.dependency_overrides[payload_logs.get_current_user_id] = lambda: "alice"
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen()
    url = f"http://127.0.0.1:{listener.getsockname()[1]}"
    server = uvicorn.Server(uvicorn.Config(app, lifespan="off", log_level="error"))
    serving = asyncio.create_task(server.serve(sockets=[listener]))
    process = None
    try:
        async with asyncio.timeout(5):
            while not server.started:
                await asyncio.sleep(0.01)
        ready = tmp_path / "ready.json"
        process = await asyncio.create_subprocess_exec(
            str(payload_binary), "-test.run=^TestPayloadObservationFixture$", "-test.timeout=90s", "-test.v",
            env={**os.environ, "BLADE_PAYLOAD_WORKSPACE": str(manager.workspace), "BLADE_PAYLOAD_API": go_payload_url + "/db/" + base64.urlsafe_b64encode(str(manager.workspace / ".sessions.db").encode()).decode().rstrip("="),
                 "BLADE_PAYLOAD_READY": str(ready)},
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        async with asyncio.timeout(45):
            while not ready.exists():
                if process.returncode is not None:
                    stdout, stderr = await process.communicate()
                    pytest.fail(stdout.decode() + stderr.decode())
                await asyncio.sleep(0.02)
        completed = json.loads(ready.read_text())
        await store.close_session("s1")
        with store._sessionmaker() as connection:
            metrics = connection.execute(sa.select(LlmCallMetric.__table__)).mappings().all()
            raw_snapshots = connection.execute(sa.select(LlmPayload.request_body_json)).scalars().all()
        assert len(metrics) == completed["requests"] == 9
        assert len({item["id"] for item in metrics}) == 9
        assert {"compact", "http-error", "sse-error", "cancel"} <= {item["model"] for item in metrics}
        assert not any(item["model"] == "plan" for item in metrics)
        assert all(item["chat_run_id"] == "payload-run" and item["source"] == "ui" for item in metrics)
        assert sum(item["error"] is not None for item in metrics) == 4
        assert any("cancel" in (item["error"] or "") for item in metrics)
        assert all(item["duration_ms"] is not None and item["duration_ms"] >= 0 for item in metrics)
        assert all(value is None for value in raw_snapshots)
        async with httpx.AsyncClient(base_url=url) as client:
            listing = await client.get("/api/sessions/s1/payloads")
            assert listing.status_code == 200, listing.text
            assert len(listing.json()) == 5
            details = []
            for item in listing.json():
                response = await client.get(f"/api/sessions/s1/payloads/{item['id']}")
                assert response.status_code == 200, response.text
                details.append(response.json())
            child = next(item for item in details if item["loop_name"].startswith("agent:"))
            assert child["response_summary"]["finish_reason"] == "stop"
            assert child["response_summary"]["content_len"] == 2
            assert child["response_summary"]["usage"]["prompt_tokens_details"]["cached_tokens"] == 3
            root = next(item for item in details if item["loop_name"] == "root")
            assert root["decision_trace"]["call_role"] == "compaction"
            refs = [part["image_url"]["url"]
                    for message in child["request_body"]["messages"] if isinstance(message.get("content"), list)
                    for part in message["content"] if part.get("type") == "image_url"]
            assert refs == [f"/api/sessions/s1/media/{completed['asset_id']}?variant=model-v1"]
            async with httpx.AsyncClient(base_url=completed["media_url"]) as media:
                image = await media.get(refs[0], headers={"Authorization": "Bearer fixture"})
            assert image.status_code == 200 and image.headers["content-type"].startswith("image/")
            variant = manager.history_dir("s1") / "media" / f"{completed['asset_id']}.model-v1"
            assert image.content == variant.read_bytes()
        encoded = json.dumps(details)
        assert "provider-secret" not in encoded and "data:image/" not in encoded
        assert "custom-token-marker" not in encoded
        assert "prefixed-token-marker" not in encoded
        assert "Authorization" not in encoded
        assert "provider-secret" not in str(metrics)
        assert "custom-token-marker" not in str(metrics)
        assert "prefixed-token-marker" not in str(metrics)
        assert all(item["cached_tokens"] == 3 for item in metrics if item["error"] is None)
        now = datetime.now(timezone.utc)
        stats = store.query_cache_stats(start=(now - timedelta(days=1)).isoformat(), end=(now + timedelta(days=1)).isoformat(), interval="1h", source="ui")
        assert stats["summary"]["total_requests"] == 5
        assert stats["summary"]["total_prompt_tokens"] == 50
        assert len(list((manager.workspace / ".payloads" / "s1").glob("*.json"))) == 5
        assert not (manager.session_root("s1") / ".payloads").exists()
        assert b"request_body" not in (manager.history_dir("s1") / "session.jsonl").read_bytes()
    finally:
        if process is not None:
            stdout, stderr = await asyncio.wait_for(process.communicate(), 10)
            assert process.returncode == 0, stdout.decode() + stderr.decode()
        server.should_exit = True
        await asyncio.wait_for(serving, 5)
        listener.close()
        await store.aclose()
