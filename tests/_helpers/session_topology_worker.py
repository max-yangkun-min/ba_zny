"""Independent Python process for the Go session topology regression.

Real FastAPI, BusinessSocket, input preparation and shared SessionManager;
external runtime provisioning/registry/app installations are fixture providers.
"""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import json
import os
from pathlib import Path
import sys
from types import SimpleNamespace
from unittest.mock import AsyncMock

from fastapi import FastAPI
from redis.asyncio import Redis
import uvicorn

from blade_agent.host.sessions import SessionManager
from blade_agent.server import deps, service_auth, socketio_handlers as handlers, runner_input
from blade_agent.server.routes import app_cli
from blade_agent.server.runner_adapter import RunnerAdapter
from blade_agent.server.runner_client import RunnerInternalClient
from blade_agent.server.socketio_bridge import BusinessSocket
from blade_agent.server.session_access import extract_session_access_host, SessionAccessHostStore
from blade_agent.server.session_message_queue import SessionMessageQueueService, SessionMessageQueueStore
from tests._helpers.history import bind_offline_history
from tests._helpers.replay import make_context_engine

workspace, ready, port = Path(sys.argv[1]), Path(sys.argv[2]), int(sys.argv[3])
manager = SessionManager(workspace)
bind_offline_history(manager)
engine = make_context_engine(workspace.parent / f"worker-{port}", manager)
engine.ensure_user_home_async = AsyncMock()
runtime = SimpleNamespace(runtime_type="daemon", runtime_state="active", daemon_id="fixture")
index = SimpleNamespace(get=lambda _: runtime, get_including_closed=lambda _: runtime)
queue = SessionMessageQueueService(SessionMessageQueueStore(manager.workspace / ".sessions.db"))
sio = BusinessSocket()
for module in (deps, handlers):
    module.get_engine = lambda: engine
    module.get_session_message_queue = lambda: queue
    module.get_session_access_host_store = lambda: SessionAccessHostStore(workspace)
    module.get_session_runtime_index = lambda: index
handlers._license_ok = AsyncMock(return_value=True)
deps.get_registry_pat_for_user = lambda *args, **kwargs: None
deps.get_socketio_server = lambda: sio
app_cli.reconcile_app_background_refs = AsyncMock()
# Only execution/provider acquisition is stubbed; context files use the shared
# runtime directory so independent Python processes exercise the real file lock.
app_cli._session_paths = lambda _, sid: (manager.runtime_state_dir(sid), str(manager.runtime_state_display_path(sid)))
app_cli.get_app_cli_runtime = lambda _, sid, **kwargs: ({"BLADE_APP_CONTEXT_FILE": f"{manager.runtime_state_display_path(sid)}/app-cli/contexts/{kwargs['context_snapshot_id']}.json"} if "context_snapshot_id" in kwargs else {})
handlers.register_handlers(sio)

@sio.on("connect")
async def connect(sid, environ, auth):
    await sio.save_session(sid, {"user_id": "u", "access_host": extract_session_access_host(environ)})
    return True

sio.on("disconnect", AsyncMock())

@asynccontextmanager
async def lifespan(app):
    async def attach():
        while not ready.exists():
            await asyncio.sleep(.01)
        config = json.loads(ready.read_text())
        redis = Redis.from_url("redis://" + config["redis"], decode_responses=True, protocol=2)
        client = RunnerInternalClient(config["url"])
        adapter = RunnerAdapter(engine, redis, client, None)
        engine.set_runner(adapter)
        deps.get_runner_redis = lambda: redis
        deps.get_runner_internal_client = lambda: client
        deps.get_runner_adapter = handlers.get_runner_adapter = lambda: adapter
        await sio.start()
        app.state.attached = True
        return client, redis
    task = asyncio.create_task(attach())
    yield
    if task.done() and not task.cancelled() and task.exception() is None:
        client, redis = task.result()
        await sio.close()
        await client.close()
        await redis.aclose()
    else:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)

service_auth.configure(workspace)
os.environ["BLADE_AGENT_SERVICE_URL"] = f"http://127.0.0.1:{port}"
app = FastAPI(lifespan=lifespan)
app.include_router(sio.router())
app.include_router(runner_input.router)

@app.get("/fixture/health")
async def health():
    return {"attached": getattr(app.state, "attached", False), "pid": os.getpid()}

uvicorn.run(app, host="127.0.0.1", port=port, log_level="error", ws="none")
