"""SDK -> public gateway -> Go owner -> Python commit over real local HTTP."""

from __future__ import annotations

import asyncio
import json
import os
import socket
from types import SimpleNamespace
from unittest.mock import AsyncMock

from fastapi import FastAPI
import httpx
import httpx2
import pytest
import uvicorn

from blade_agent.host.tool_host import session_mcp
from blade_agent.server import deps, runner_maintenance, service_auth
from blade_agent.server.routes import session_configuration as config
from blade_agent.server.runner_client import RunnerInternalClient
from blade_agent_kit import BladeAgentClient
from tests.test_replay_public_lifecycle import (
    replay_public_binary as replay_public_binary,
)
from tests.test_session_configuration import session as session, _package, _payload

pytestmark = [
    pytest.mark.process,
    pytest.mark.asyncio,
    pytest.mark.usefixtures("offline_model_http"),
]


@pytest.mark.parametrize("source", ["asset", "inline"])
async def test_configuration_upgrade_through_sdk_and_go_owner(
    session, tmp_path, monkeypatch, replay_public_binary, source
):
    engine, sid = session
    manager = engine.session_manager
    service_auth.configure(manager.workspace)
    service_auth._load_or_create_key()
    monkeypatch.setattr(config, "_registry_token", AsyncMock(return_value=None))
    app = FastAPI()
    app.include_router(config.router)
    app.include_router(runner_maintenance.router)
    app.dependency_overrides[deps.get_current_auth] = lambda: SimpleNamespace(
        user_id="alice", token=""
    )
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen()
    python_url = f"http://127.0.0.1:{listener.getsockname()[1]}"
    server = uvicorn.Server(
        uvicorn.Config(app, log_level="error", lifespan="off", ws="none")
    )
    serving = asyncio.create_task(server.serve(sockets=[listener]))
    process = internal = None
    history = manager.history_dir(sid) / "session.jsonl"
    before = history.read_bytes()
    package = _package(tmp_path / "target", "2.0.0", "SDK_UPGRADED_ROLE", ("audit",))
    payload = _payload(
        engine,
        sid,
        package,
        memory_enabled=False,
        disable_tools=[],
        skip_confirmations=True,
    )
    if source == "inline":
        del payload["configuration"]["session_solution_asset_id"]
        payload["configuration"]["session_solution_files"] = [
            {"path": p.relative_to(package).as_posix(), "content": p.read_text()}
            for p in package.rglob("*") if p.is_file()
        ]
    try:
        async with asyncio.timeout(5):
            while not server.started:
                await asyncio.sleep(0.01)
        ready = tmp_path / "go-ready.json"
        process = await asyncio.create_subprocess_exec(
            str(replay_public_binary),
            "-test.run=^TestReplayPublicFixtureServer$",
            "-test.v",
            env={
                **os.environ,
                "BLADE_REPLAY_WORKSPACE": str(manager.workspace),
                "BLADE_REPLAY_PYTHON_URL": python_url,
                "BLADE_REPLAY_READY": str(ready),
            },
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        async with asyncio.timeout(10):
            while not ready.exists():
                if process.returncode is not None:
                    out, err = await process.communicate()
                    pytest.fail(out.decode() + err.decode())
                await asyncio.sleep(0.01)
        transport = json.loads(ready.read_text())
        internal = RunnerInternalClient(transport["url"])
        monkeypatch.setattr(deps, "get_runner_internal_client", lambda: internal)
        async with BladeAgentClient(transport["socket"], token="fixture") as sdk:
            initial = await sdk.get_session_configuration(sid)
            assert initial["version"] is None and initial["revision"] == 0
            monkeypatch.setattr(
                session_mcp.httpx2.AsyncClient,
                "post",
                AsyncMock(return_value=httpx2.Response(200, json={"tools": []})),
            )
            with pytest.raises(httpx.HTTPStatusError) as rejected:
                await sdk.update_session_configuration(sid, {
                    **payload["configuration"],
                    "mcp_sources": [{
                        "id": "reports",
                        "url": "https://adapter.example/mcp/url-secret",
                        "bearer_token": "bearer-secret",
                        "exposure": "eager",
                        "include_tools": ["fetch_report", "https://example.test/?secret=url-secret", "bearer-secret"],
                    }],
                })
            assert rejected.value.response.status_code == 422
            assert rejected.value.response.json() == {
                "detail": "MCP 来源「reports」缺少 3 个已配置工具（fetch_report），请核对工具名单后重新提交。"
            }
            applied = await sdk.update_session_configuration(
                sid, payload["configuration"]
            )
            assert applied["version"] == "pa-v2" and applied["revision"] == 1
            assert applied["configuration"]["solution_version"] == "2.0.0"
            assert applied["configuration"]["memory_enabled"] is False
            assert (await sdk.get_session_configuration(sid)) == applied
            assert (
                await sdk.update_session_configuration(sid, payload["configuration"])
            ) == applied
        assert history.read_bytes() == before
        assert (
            manager.read_session_setup_snapshot(sid)["prompt_source"]
            == "SDK_UPGRADED_ROLE"
        )
    finally:
        if process is not None:
            out, err = await asyncio.wait_for(process.communicate(), timeout=10)
            assert process.returncode == 0, out.decode() + err.decode()
        if internal is not None:
            await internal.close()
        server.should_exit = True
        await asyncio.wait_for(serving, timeout=5)
