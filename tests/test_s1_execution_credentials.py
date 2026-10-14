"""S1 run credentials stay scoped across crypto, queries and concurrent workers."""
import asyncio
import base64
import json
import subprocess
import threading
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from cryptography.exceptions import InvalidTag
from pydantic import ValidationError

from blade_agent.host.run_credentials import run_registry_token, scoped_run_registry_token
from blade_agent.server import deps, service_auth
from blade_agent.server.routes import internal_runner
from blade_agent.server.runner_dispatch import ChatInput, submit_run
from blade_agent.server.runtime_env_crypto import (
    decrypt_runtime_secrets, derive_daemon_token, encrypt_runtime_secrets,
)


@pytest.fixture(scope="module")
def secrets_bridge(tmp_path_factory):
    root = Path(__file__).resolve().parents[1]
    binary = tmp_path_factory.mktemp("secrets") / "bridge"
    subprocess.run(["go", "build", "-o", str(binary), "./internal/runner/serviceauth/testdata/runtime_secrets"],
                   cwd=root / "ba", check=True, capture_output=True)
    return binary


@pytest.mark.process
@pytest.mark.parametrize("session,run", [("s1", "r1"), ("会话<&\u2028", "运行>\u2029")])
def test_secrets_interop_aad_and_tamper(secrets_bridge, session, run):
    key = bytes(range(32))
    env = {"API_KEY": "environment-secret", "中文": "value"}
    bearer = "request-only-bearer"
    request = {"Key": key.hex(), "Session": session, "Run": run, "RegistryToken": bearer}
    encrypted = encrypt_runtime_secrets(key, session, run, env, registry_token=bearer)
    result = subprocess.run([str(secrets_bridge)], input=json.dumps({**request, "Ciphertext": encrypted}),
                            text=True, capture_output=True, check=True)
    assert json.loads(result.stdout) == {"runtime_env": env, "registry_token": bearer}
    result = subprocess.run([str(secrets_bridge)], input=json.dumps({**request, "Env": env}),
                            text=True, capture_output=True, check=True)
    other = json.loads(result.stdout)
    assert decrypt_runtime_secrets(key, session, run, other) == (env, bearer)
    assert encrypted != other
    for sid, rid in ((session + "other", run), (session, run + "other")):
        with pytest.raises(InvalidTag):
            decrypt_runtime_secrets(key, sid, rid, other)
        rejected = subprocess.run([str(secrets_bridge)], input=json.dumps({**request, "Session": sid, "Run": rid, "Ciphertext": encrypted}), text=True, capture_output=True)
        assert rejected.returncode != 0
        assert bearer not in rejected.stderr
    raw = bytearray(base64.b64decode(other))
    raw[-1] ^= 1
    with pytest.raises(InvalidTag):
        decrypt_runtime_secrets(key, session, run, base64.b64encode(raw).decode())


@pytest.mark.asyncio
async def test_dispatch_has_one_envelope_and_no_plaintext(monkeypatch, tmp_path):
    service_auth.configure(tmp_path)
    engine = SimpleNamespace(get_session=lambda _: SimpleNamespace(user_id="alice"))
    redis = SimpleNamespace(eval=AsyncMock())
    ticket = await submit_run(engine, redis, session_id="s1", user_id="alice", input=ChatInput(message="hello"),
                              runtime_env={"API_KEY": "env-secret"}, registry_token="bearer-secret")
    payload = json.loads(redis.eval.call_args.args[-1])
    assert "env-secret" not in json.dumps(payload) and "bearer-secret" not in json.dumps(payload)
    assert set(payload) == {"session_id", "user_id", "run_id", "kind", "input", "runtime_env"}
    assert decrypt_runtime_secrets(service_auth._load_or_create_key(), "s1", ticket.run_id, payload["runtime_env"]) == ({"API_KEY": "env-secret"}, "bearer-secret")
    for field in ("registry_token", "sandbox_address", "container_id"):
        with pytest.raises(ValidationError):
            ChatInput(**{field: "untrusted"})


@pytest.mark.asyncio
async def test_registry_pat_authority_precedes_request_fallback(monkeypatch):
    thread_ids = []
    def pat(user_id):
        thread_ids.append(threading.get_ident())
        assert user_id == "alice"
        return "authority-pat"
    monkeypatch.setattr(deps, "_api_key_store", SimpleNamespace(first_active_v3_plaintext=pat))
    monkeypatch.setattr(deps, "_pat_synced_tokens", {"alice": "stale-worker-token"})
    lookup = internal_runner.RunLookup(session_id="s1", user_id="alice", registry_token="request-bearer")
    assert await internal_runner._registry_token(lookup) == "authority-pat"
    assert thread_ids[0] != threading.get_ident()
    monkeypatch.setattr(deps, "_api_key_store", SimpleNamespace(first_active_v3_plaintext=lambda _: None))
    assert await internal_runner._registry_token(lookup) == "request-bearer"
    assert await internal_runner._registry_token(lookup.model_copy(update={"registry_token": None})) is None
    assert "request-bearer" not in repr(lookup)


@pytest.mark.asyncio
async def test_platform_registry_scope_is_concurrent_and_does_not_leak(monkeypatch, tmp_path):
    monkeypatch.setattr(deps, "_api_key_store", None)
    from blade_agent.core.runtime.types import ToolResult
    seen = []
    async def call(_name, _args, *, context):
        await asyncio.sleep(0)
        scoped, token = run_registry_token(context.session_id)
        assert scoped
        seen.append((context.session_id, token))
        from blade_agent.host.sessions.history_writes import request_history_record, pending_history_path
        assert pending_history_path() == tmp_path / "session.jsonl"
        request_history_record({"kind": "model_image_filter", "entry_ids": ["image-1"]})
        assert run_registry_token("different-session") == (True, None)
        assert await asyncio.to_thread(run_registry_token, context.session_id) == (True, token)
        return ToolResult(output="ok")
    registry = SimpleNamespace(list_runtime_names=lambda: ["skill:ReadSkill"], call_tool=call)
    monkeypatch.setattr(internal_runner, "build_mode_tool_registry", lambda *_args, **_kw: registry)
    workspace = SimpleNamespace(tool_cwd="/root", host_path=tmp_path, runtime_home="/root", path_namespace="sandbox")
    engine = SimpleNamespace(get_session=lambda _: SimpleNamespace(user_id="alice"),
        session_manager=SimpleNamespace(read_mcp_sources=lambda *_args, **_kw: [], history_dir=lambda _: tmp_path, mode_manager=SimpleNamespace(get_spec=lambda _: SimpleNamespace(tool_filter=None)), get_mode=lambda _: "planning"),
        runtime_services=SimpleNamespace(_tool_registry=object(), _workspace_context=lambda _: workspace))
    results = await asyncio.gather(*(internal_runner.call_platform_tool(internal_runner.PlatformToolCall(
        session_id=sid, user_id="alice", name="skill:ReadSkill", registry_token=token), None, engine)
        for sid, token in (("s1", "bearer-one"), ("s2", "bearer-two"), ("s3", None))))
    assert set(seen) == {("s1", "bearer-one"), ("s2", "bearer-two"), ("s3", None)}
    assert all(result["append_records"] == [{"kind": "model_image_filter", "entry_ids": ["image-1"]}] for result in results)
    assert run_registry_token("s1") == (False, None)
    with pytest.raises(RuntimeError), scoped_run_registry_token("s1", "temporary"):
        raise RuntimeError("failure")
    assert run_registry_token("s1") == (False, None)


@pytest.mark.asyncio
async def test_run_spec_returns_cold_inputs_and_leaves_daemon_native_unchanged(monkeypatch):
    provider = SimpleNamespace(
        get_runner_binding=AsyncMock(side_effect=AssertionError("chat must not prepare Docker")),
        background_host_root=lambda: Path("/host/bg"),
        _background=SimpleNamespace(container_root=lambda: "/root/.blade/runtime/s1/bg_logs"),
    )
    from blade_agent.host.sandbox import runner_spec
    monkeypatch.setattr(runner_spec, "runner_sandbox_spec", lambda _: {
        "sandbox_service": {"user_id": "oauth-alice"},
        "bg_wrapper_path": "/root/.blade/runtime/s1/supervisor/bg_wrapper.sh",
    })
    engine = SimpleNamespace(get_session=lambda _: SimpleNamespace(user_id="alice"), _pre_chat_resource_sync=AsyncMock(), _execution_runtime=SimpleNamespace(runtime_for_session=lambda _: SimpleNamespace(sandbox=SimpleNamespace(provider=provider))))
    monkeypatch.setattr(internal_runner, "_run_spec", lambda *_: {
        "runtime_type": "sandbox", "bg_host_root": "/host/bg",
    })
    lookup = internal_runner.RunLookup(session_id="s1", user_id="alice")
    assert await internal_runner.get_run_spec(lookup, None, engine) == {
        "runtime_type": "sandbox", "sandbox_service_spec": {"user_id": "oauth-alice"},
        "bg_wrapper_path": "/root/.blade/runtime/s1/supervisor/bg_wrapper.sh",
        "bg_host_root": "/host/bg", "bg_container_root": "/root/.blade/runtime/s1/bg_logs"}
    for runtime_type in ("daemon", "native"):
        monkeypatch.setattr(internal_runner, "_run_spec", lambda *_: {"runtime_type": runtime_type, "daemon_id": "device"})
        assert await internal_runner.get_run_spec(lookup, None, engine) == {"runtime_type": runtime_type, "daemon_id": "device"}
    provider.get_runner_binding.assert_not_awaited()


def test_daemon_token_matches_known_hmac():
    import hashlib
    import hmac
    key = bytes(range(32))
    assert derive_daemon_token(key, "full-container-id") == hmac.new(key, b"full-container-id", hashlib.sha256).hexdigest()
    assert derive_daemon_token(key, "full-container-id") != derive_daemon_token(key, "other")
