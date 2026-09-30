"""Real Redis + distinct Python ingress/query processes + Go consumer."""
import asyncio
import json
import multiprocessing
from pathlib import Path
import socket
import subprocess
import time
from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI
import uvicorn

from blade_agent.server import deps, service_auth
from blade_agent.server.routes import internal_runner
from blade_agent.server.runner_dispatch import ChatInput, submit_run


def _query_worker(workspace, pipe):
    service_auth.configure(Path(workspace))
    # This worker has never received the request environment.
    engine = SimpleNamespace(
        get_session=lambda _: SimpleNamespace(user_id="alice", session_env={}),
        _resolve_session_user_id=lambda _: "alice",
    )
    deps.compose_blade_cli_env = lambda *_args, **_kw: {"BLADE_API_TOKEN": "trusted-token"}
    resolver = deps._make_env_resolver(
        SimpleNamespace(get_env_bucket=lambda *_: {"PATH": "/usr/bin"}), deps.RuntimeEnvStore(), engine,
    )
    engine.runtime_services = SimpleNamespace(_env_resolver=resolver)
    app = FastAPI()
    app.include_router(internal_runner.router)
    app.dependency_overrides[deps.get_engine] = lambda: engine
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    sock.listen()
    pipe.send(f"http://127.0.0.1:{sock.getsockname()[1]}")
    pipe.close()
    uvicorn.Server(uvicorn.Config(app, log_level="error")).run(sockets=[sock])


def _ingress_worker(workspace, url, pipe):
    import redis.asyncio as redis
    service_auth.configure(Path(workspace))

    async def send():
        client = redis.from_url(url)
        try:
            engine = SimpleNamespace(get_session=lambda _: SimpleNamespace(user_id="alice"))
            ticket = await submit_run(engine, client, session_id="s1", user_id="alice", input=ChatInput(
                message="输入", display_message="显示", thinking_override=False, headless=True,
                output_schema={"type": "object"}, start_reason="background", room_note="现场",
                model_override="chosen", reasoning_level_override="off", compaction_ratio=0.5,
                app_runtime_note="app", client_request_id="client-1",
                kb_note={"kb_ids": [1], "content": "笔记"}, branch_tip="tip",
            ), runtime_env={"API_KEY": "ingress-secret", "seat_ip": "192.0.2.4",
                            "BLADE_API_TOKEN": "must-not-replace"})
            pipe.send(ticket.run_id)
        finally:
            await client.aclose()
            pipe.close()
    asyncio.run(send())


@pytest.mark.docker
@pytest.mark.process
def test_real_redis_separate_workers_and_go_decrypt(tmp_path):
    root = Path(__file__).resolve().parents[1]
    binary = tmp_path / "dispatch-bridge"
    subprocess.run(["go", "build", "-o", str(binary), "./internal/runner/serviceauth/testdata/dispatch"],
                   cwd=root / "ba", check=True, capture_output=True)
    container = subprocess.check_output([
        "docker", "run", "--rm", "-d", "-p", "127.0.0.1::6379", "redis:7.4-alpine",
    ], text=True).strip()
    context = multiprocessing.get_context("spawn")
    workers = []
    try:
        address = subprocess.check_output(["docker", "port", container, "6379"], text=True).strip()
        redis_url = "redis://" + address
        # Redis readiness is bounded; no fixed host ports or arbitrary long sleeps.
        import redis
        client = redis.from_url(redis_url)
        deadline = time.monotonic() + 5
        while True:
            try:
                client.ping()
                break
            except redis.ConnectionError:
                if time.monotonic() >= deadline:
                    raise
                time.sleep(0.01)
        service_auth.configure(tmp_path)
        key = service_auth._load_or_create_key()
        query_receive, query_send = context.Pipe(duplex=False)
        query = context.Process(target=_query_worker, args=(str(tmp_path), query_send))
        query.start()
        workers.append(query)
        assert query_receive.poll(5)
        query_url = query_receive.recv()
        deadline = time.monotonic() + 5
        with httpx.Client() as http:
            while True:
                try:
                    response = http.post(query_url + "/internal/runner/tool-env",
                                         headers={"Authorization": "Bearer " + key.hex()},
                                         json={"session_id": "s1", "user_id": "alice", "runtime_env": {}})
                    assert response.status_code == 200
                    break
                except httpx.ConnectError:
                    if time.monotonic() >= deadline:
                        raise
                    time.sleep(0.01)
        ingress_receive, ingress_send = context.Pipe(duplex=False)
        ingress = context.Process(target=_ingress_worker, args=(str(tmp_path), redis_url, ingress_send))
        ingress.start()
        workers.append(ingress)
        assert ingress_receive.poll(5)
        run_id = ingress_receive.recv()
        ingress.join(5)
        assert ingress.exitcode == 0
        payload = client.xrange("runs:pending")[0][1][b"payload"]
        assert b"ingress-secret" not in payload and b"must-not-replace" not in payload
        completed = subprocess.run([str(binary)], input=json.dumps({
            "RedisURL": redis_url, "QueryURL": query_url, "Key": key.hex(),
        }), capture_output=True, text=True, check=True, timeout=5)
        resolved = json.loads(completed.stdout)
        assert resolved["run_id"] == run_id
        assert resolved["env"]["API_KEY"] == "ingress-secret"
        assert resolved["env"]["seat_ip"] == "192.0.2.4"
        assert resolved["env"]["BLADE_API_TOKEN"] == "trusted-token"
        assert resolved["input"]["thinking_override"] is False
        assert resolved["input"]["display_message"] == "显示"
        assert resolved["input"]["kb_note"]["content"] == "笔记"
        assert resolved["input"]["model_override"] == "chosen"
        assert resolved["input"]["reasoning_level_override"] == "off"
        assert resolved["input"]["compaction_ratio"] == 0.5
        assert resolved["input"]["app_runtime_note"] == "app"
        assert resolved["input"]["client_request_id"] == "client-1"
        assert resolved["input"]["start_reason"] == "background"
        assert resolved["input"]["room_note"] == "现场"
        assert resolved["input"]["branch_tip"] == "tip"
        assert resolved["input"]["output_schema"] == {"type": "object"}
        assert client.xlen("runs:pending") == 0
        client.close()
    finally:
        for worker in workers:
            if worker.is_alive():
                worker.terminate()
            worker.join(5)
        subprocess.run(["docker", "stop", container], check=True, capture_output=True)
