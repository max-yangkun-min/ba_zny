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
from blade_agent.server.session_access import SessionAccessHostStore
from blade_agent.server.session_message_queue import SessionMessageQueueService, SessionMessageQueueStore
from tests._helpers.history import bind_offline_history
from tests._helpers.replay import make_context_engine

workspace, ready, port = Path(sys.argv[1]), Path(sys.argv[2]), int(sys.argv[3])
manager = SessionManager(workspace)
bind_offline_history(manager)
engine = make_context_engine(workspace.parent / f"worker-{port}", manager)
engine.ensure_user_home_async = AsyncMock()


queue = SessionMessageQueueService(SessionMessageQueueStore(manager.workspace / ".sessions.db"))
sio = BusinessSocket()
for module in (deps, handlers):
    module.get_engine = lambda: engine
    module.get_session_message_queue = lambda: queue
    module.get_session_access_host_store = lambda: SessionAccessHostStore(workspace)

handlers._license_ok = AsyncMock(return_value=True)
deps.get_registry_pat_for_user = lambda *args, **kwargs: None
deps.get_socketio_server = lambda: sio
app_cli.reconcile_app_background_refs = AsyncMock()
app_cli._session_paths = lambda _, sid: (manager.runtime_state_dir(sid), str(manager.runtime_state_display_path(sid)))
app_cli.get_app_cli_runtime = lambda _, sid, **kwargs: ({"BLADE_APP_CONTEXT_FILE": f"{manager.runtime_state_display_path(sid)}/app-cli/contexts/{kwargs['context_snapshot_id']}.json"} if "context_snapshot_id" in kwargs else {})
handlers.register_handlers(sio)
sio.on("disconnect", AsyncMock())

@asynccontextmanager
async def lifespan(app):
    async def attach():
        while not ready.exists():
            await asyncio.sleep(.01)
        config = json.loads(ready.read_text())
        redis = Redis.from_url(config["redis"] if "://" in config["redis"] else "redis://" + config["redis"], decode_responses=True, protocol=2)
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

if len(sys.argv) > 4 and sys.argv[4] == "latency":
    from pytest import MonkeyPatch
    from tests._helpers.model_http import offline_model_metadata
    from tests._helpers.replay import bind_query_sandbox
    from blade_agent.server.routes import internal_runner
    patch = MonkeyPatch()
    metadata = offline_model_metadata.__wrapped__(patch)
    model_http = next(metadata)
    model_http.catalog = {"data": [{"id": "test-model"}]}
    from blade_agent.server.auth import UserDB
    from blade_agent.server.model_catalog import ModelCatalogService
    from blade_agent.server.runtime_model_config import RuntimeModelSettingsStore
    deps._runtime_model_config_store = RuntimeModelSettingsStore(UserDB(workspace / ".sessions.db"))
    deps._startup_model_config = engine._config.model_copy(update={"base_url": "https://model.fixture/v1"})
    deps._model_catalog_service = ModelCatalogService()
    bind_query_sandbox(engine, patch)
    from tests._helpers.latency import bind_shared_instruction_home
    home = bind_shared_instruction_home(engine, patch, "pa-wait01", "u")
    (home / ".agents" / "AGENTS.md").write_text("Fixture shared-HOME instructions", encoding="utf-8")
    deps._api_key_store = None
    deps._engine = engine
    app.include_router(internal_runner.router)
    from blade_agent.server import runner_maintenance
    from blade_agent.server.auth import AuthenticatedUser
    from blade_agent.server.routes import session_configuration
    app.dependency_overrides[deps.get_current_auth] = lambda: AuthenticatedUser(
        user_id="u", username="Fixture", avatar_url=None, token="fixture"
    )
    # Production discovery uses its fixed internal port. Map only that address
    # to this fixture's isolated, service-authenticated Go listener; keep real
    # HTTP discovery and the original source capability unchanged.
    import httpx2
    from types import SimpleNamespace
    from blade_agent.host.tool_host import session_mcp
    class FixtureDiscoveryClient(httpx2.AsyncClient):
        async def post(self, url, **kwargs):
            if url == "http://127.0.0.1:18021/api/internal/session-mcp/discover":
                target = json.loads(ready.read_text())["url"]
                url = target + "/api/internal/session-mcp/discover"
                kwargs["headers"] = {**kwargs.get("headers", {}),
                    "Authorization": "Bearer " + service_auth._load_or_create_key().hex()}
            return await super().post(url, **kwargs)
    patch.setattr(session_mcp, "httpx2", SimpleNamespace(AsyncClient=FixtureDiscoveryClient))
    app.include_router(session_configuration.router)
    app.include_router(runner_maintenance.router)
    if os.environ.get("BLADE_PA_CREATE_FIXTURE") == "1":
        from blade_agent.host.solutions import SolutionInitFailed
        from blade_agent.server.routes import _go_session_creation, sessions

        run_init = engine._run_solution_init_async

        async def run_probe_init(session_id, solution, role_id, **kwargs):
            if solution.id != "creation-init-probe":
                return await run_init(session_id, solution, role_id, **kwargs)
            assert solution.role(role_id).setup_dir.joinpath("init", "run.sh").is_file()
            assert manager.index.get(session_id) is not None
            from blade_agent.server.session_computer_store import SessionComputerStore

            links = await asyncio.to_thread(SessionComputerStore(workspace / ".sessions.db").links, session_id)
            assert links == {"fixture-computer-u": False}
            (workspace.parent / "failed-init-session").write_text(session_id, encoding="utf-8")
            raise SolutionInitFailed(exit_code=17, stdout_tail="fixture init failure", stderr_tail="")

        patch.setattr(engine, "_run_solution_init_async", run_probe_init)
        deps._user_db = UserDB(workspace / ".sessions.db")
        patch.setattr(sessions, "get_engine", lambda: engine)
        app.include_router(_go_session_creation.router)

uvicorn.run(app, host="127.0.0.1", port=port, log_level="error", ws="none")
