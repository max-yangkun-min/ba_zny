"""Sandbox support work must not contend with chat's default executor."""

from __future__ import annotations
import ast
import contextvars
import threading
from pathlib import Path
import pytest
from blade_agent.host.sandbox import blocking_io
from blade_agent.host.sandbox.blocking_io import sandbox_support_to_thread


def test_sandbox_layer_has_no_local_docker_client_or_default_executor_calls():
    offenders = []
    for path in Path(blocking_io.__file__).parent.glob("*.py"):
        if path.name in {"local.py", "sandbox.py"}:
            continue
        for node in ast.walk(ast.parse(path.read_text())):
            if isinstance(node, ast.Call) and ast.unparse(node.func) in {
                "asyncio.to_thread",
                "docker.from_env",
                "docker.DockerClient",
                "docker.APIClient",
            }:
                offenders.append(f"{path.name}:{node.lineno}")
    repo = Path(__file__).resolve().parents[1]
    for source in [repo / "host/src", repo / "server/src"]:
        for path in source.rglob("*.py"):
            for node in ast.walk(ast.parse(path.read_text())):
                modules = []
                if isinstance(node, ast.Import):
                    modules = [entry.name for entry in node.names]
                elif isinstance(node, ast.ImportFrom) and node.module:
                    modules = [node.module]
                if any(name.split(".")[0] in {"docker", "python_on_whales"} for name in modules):
                    offenders.append(f"{path}:{node.lineno} imports a retired Docker client")
    assert not offenders, offenders


@pytest.mark.asyncio
async def test_sandbox_support_pool_preserves_context_and_leaves_event_loop():
    source = contextvars.ContextVar("source", default="unset")
    source.set("bss-request")
    name, value = await sandbox_support_to_thread(
        lambda: (threading.current_thread().name, source.get())
    )
    assert name.startswith("blade-sandbox-support")
    assert value == "bss-request"
