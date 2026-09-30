"""Small replay fixtures independent of retired Python-loop test modules."""
from __future__ import annotations

from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from blade_agent.core.events import Event
from blade_agent.core.runtime.types import LLMRequestConfig
from blade_agent.host.engine import Engine
from blade_agent.host.orchestrator.chat_types import WorkspaceRuntimeContext
from tests._helpers.history import bind_offline_history as bind_offline_history

class _QueuedLLM:
    def __init__(self, responses: list[dict[str, Any] | Callable[[list[dict[str, Any]]], dict[str, Any]]]) -> None:
        self._responses = list(responses)
        self.complete_calls: list[list[dict[str, Any]]] = []

    async def complete(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]] | None = None,
        config: LLMRequestConfig | None = None,
        on_delta: Callable[[Any], None] | None = None,
        on_reasoning_delta: Callable[[str], None] | None = None,
        on_tool_call_created: Callable[[Any], None] | None = None,
    ) -> dict[str, Any]:
        del tools, config, on_delta, on_reasoning_delta
        self.complete_calls.append([dict(item) for item in messages])
        response = self._responses.pop(0)
        if callable(response):
            response = response(messages)
        if on_tool_call_created is not None:
            for tool_call in response.get("tool_calls", []):
                on_tool_call_created(tool_call)
        return response

    def prepare_history(
        self,
        messages: list[dict[str, Any]],
        *,
        config: LLMRequestConfig | None = None,
    ) -> list[dict[str, Any]]:
        del config
        return [dict(item) for item in messages]

    @property
    def default_model(self) -> str:
        return "fake-model"


def _llm_context_names(
    messages: list[dict[str, Any]],
    entries: list[dict[str, Any]],
) -> list[str]:
    # The Go model receives provider-normalized messages, which intentionally
    # omit internal _context/_entry_id metadata. Match the actual persisted
    # Context content, not an assumed position in the provider request.
    contexts = [entry for entry in entries if entry.get("kind") == "context"]
    names: list[str] = []
    for message in messages:
        for entry in contexts:
            if (message.get("_entry_id") == entry.get("id")
                    or message.get("content") == entry.get("message", {}).get("content")):
                names.append(str(entry["data"]["contribution_name"]))
                break
    return names


def _bind_native_workspace(
    engine: Engine,
    session_id: str,
    workspace: Path,
    runtime_home: Path,
) -> None:
    engine.session_manager.update_workspace_path(session_id, str(workspace))
    context = WorkspaceRuntimeContext(
        host_path=workspace,
        tool_cwd=str(workspace),
        lease_binding="native:parity",
        validate_host_path=False,
        runtime_home=str(runtime_home),
        path_namespace="native",
    )
    engine._workspace_context_for_session = lambda _session_id: context


class _RecordingEventHandler:
    def __init__(self) -> None:
        self.events: list[Event] = []

    def on_event(self, event: Event) -> None:
        self.events.append(event)




async def run_go_context_turn(engine: Engine, binary: Path, session_id: str, message: Any,
                              output: str, monkeypatch: Any, *,
                              run_input: dict[str, Any] | None = None,
                              child: bool = False, pause_child: bool = False,
                              after_run_spec: Callable[[], None] | None = None) -> dict[str, Any]:
    """Execute the Go loop against the real authenticated Python Context route."""
    import asyncio
    import json
    import socket
    from types import SimpleNamespace
    from uuid import uuid4

    from fastapi import FastAPI
    import uvicorn

    from blade_agent.server import deps, service_auth
    from blade_agent.server.routes import internal_runner
    from blade_agent.server.runner_dispatch import ChatInput

    user_id = engine.get_session(session_id).user_id
    service_auth.configure(engine.session_manager.workspace)
    key = service_auth._load_or_create_key().hex()
    # Execution itself is a no-tool model turn. Its workspace/Context loaders
    # stay real; binding lookup only avoids creating a Docker container.
    monkeypatch.setattr(deps, "get_session_runtime_index", lambda: SimpleNamespace(
        get=lambda _: SimpleNamespace(runtime_type="daemon", daemon_id="fixture"),
    ))
    input_fields = {"message": message, **(run_input or {})}
    lookup = internal_runner.RunLookup(
        session_id=session_id, user_id=user_id, input=ChatInput.model_validate(input_fields),
    )
    spec = await asyncio.to_thread(internal_runner._run_spec, engine, lookup)
    if after_run_spec is not None:
        await asyncio.to_thread(after_run_spec)
    app = FastAPI()
    app.include_router(internal_runner.router)
    app.dependency_overrides[deps.get_engine] = lambda: engine
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    sock.listen()
    query_url = f"http://127.0.0.1:{sock.getsockname()[1]}"
    server = uvicorn.Server(uvicorn.Config(app, log_level="error", lifespan="off"))
    task = asyncio.create_task(server.serve(sockets=[sock]))

    async def ready() -> None:
        while not server.started:
            if task.done():
                await task
                raise RuntimeError("Context query server exited before readiness")
            await asyncio.sleep(0)

    process = None
    try:
        await asyncio.wait_for(ready(), timeout=5)
        process = await asyncio.create_subprocess_exec(
            str(binary), stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        data = json.dumps({
            "Workspace": str(engine.session_manager.workspace), "QueryURL": query_url, "Key": key,
            "SessionID": session_id, "UserID": user_id, "RunID": uuid4().hex,
            "Message": message, "Output": output, "Spec": spec, "Input": input_fields,
            "InputWorkspace": str(engine.session_manager.sandbox_workspace_for_session(session_id)),
            "Child": child, "PauseChild": pause_child,
        }).encode()
        stdout, stderr = await asyncio.wait_for(process.communicate(data), timeout=25)
        assert process.returncode == 0, stderr.decode()
        result = json.loads(stdout)
        assert result["messages"], "Go runner never reached the model"
        return result
    finally:
        if process is not None and process.returncode is None:
            process.kill()
            await process.wait()
        server.should_exit = True
        await asyncio.wait_for(task, timeout=5)
        sock.close()


@pytest.fixture(scope="session")
def go_replay_baseline_binary(tmp_path_factory):
    import subprocess
    from blade_agent.host.sandbox._docker_helpers import resolve_go_binary

    go = resolve_go_binary()
    assert go is not None, "Go toolchain is required for the replay/Context integration fixture"
    binary = tmp_path_factory.mktemp("go-replay-baseline") / "runner"
    completed = subprocess.run(
        [str(go), "build", "-buildvcs=false", "-o", str(binary), "./internal/runner/loop/testdata/replay_baseline"],
        cwd=Path(__file__).parents[2] / "ba", capture_output=True, text=True, timeout=120,
    )
    assert completed.returncode == 0, completed.stderr
    return binary



def make_context_engine(root: Path, manager: Any, *, prompt_builder: Any = None) -> Engine:
    """Real retained query services with a local, unused execution provider."""
    from blade_agent.host.execution import LocalExecutionRuntime
    from blade_agent.host.llm import EngineConfig
    from tests._helpers.fake_sandbox import fake_runtime_provider

    runtime_root = root / "query-runtime"
    engine = Engine(
        root / "skills", manager.workspace, EngineConfig(model="test-model", model_auth_mode="fixed_key", api_key="fixture-key", base_url=""),
        session_manager=manager, llm_client=_QueuedLLM([]),
        execution_runtime=LocalExecutionRuntime(runtime_root, provider=fake_runtime_provider(runtime_root)),
    )
    if prompt_builder is not None:
        engine._prompt_builder = prompt_builder
    return engine


async def run_go_context_test(pattern: str, *, package: str = "./internal/runner/loop") -> None:
    """Run a migrated Context regression against its real Go implementation."""
    import asyncio
    from blade_agent.host.sandbox._docker_helpers import resolve_go_binary

    go = resolve_go_binary()
    assert go is not None, "Go toolchain is required for Context runner regression tests"
    process = await asyncio.create_subprocess_exec(
        str(go), "test", package, "-v", "-run", pattern, "-count=1",
        cwd=Path(__file__).parents[2] / "ba",
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=120)
        assert process.returncode == 0, stdout.decode() + stderr.decode()
        assert "--- PASS:" in stdout.decode(), "Go pattern matched no executed tests: " + pattern
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
