"""Both directions use real language implementations, including Unicode AAD."""
import json
import subprocess
from pathlib import Path

import pytest
from cryptography.exceptions import InvalidTag

from blade_agent.server.runtime_env_crypto import decrypt_runtime_env, encrypt_runtime_env


@pytest.fixture(scope="module")
def crypto_bridge(tmp_path_factory):
    root = Path(__file__).resolve().parents[1]
    binary = tmp_path_factory.mktemp("crypto") / "bridge"
    subprocess.run([
        "go", "build", "-o", str(binary),
        "./internal/runner/serviceauth/testdata/runtime_env",
    ], cwd=root / "ba", check=True, capture_output=True)
    return binary


@pytest.mark.process
@pytest.mark.parametrize("session,run", [("s1", "r1"), ("会话<&\u2028", "运行>\u2029")])
def test_runtime_env_interop(crypto_bridge, session, run):
    key = bytes(range(32))
    env = {"API_KEY": "test-secret", "seat_ip": "192.0.2.1", "应用变量": "中文"}
    request = {"Key": key.hex(), "Session": session, "Run": run}
    python_cipher = encrypt_runtime_env(key, session, run, env)
    result = subprocess.run(
        [str(crypto_bridge)], input=json.dumps({**request, "Ciphertext": python_cipher}),
        text=True, capture_output=True, check=True,
    )
    assert json.loads(result.stdout) == env
    result = subprocess.run(
        [str(crypto_bridge)], input=json.dumps({**request, "Env": env}),
        text=True, capture_output=True, check=True,
    )
    go_cipher = json.loads(result.stdout)
    assert decrypt_runtime_env(key, session, run, go_cipher) == env
    assert "test-secret" not in python_cipher + go_cipher
    with pytest.raises(InvalidTag):
        decrypt_runtime_env(key, session + "other", run, go_cipher)
    with pytest.raises(InvalidTag):
        decrypt_runtime_env(key, session, run + "other", go_cipher)


def test_tool_env_uses_decrypted_input_across_workers(monkeypatch):
    from types import SimpleNamespace

    from blade_agent.server import deps
    from blade_agent.server.routes import internal_runner

    monkeypatch.setattr(deps, "compose_blade_cli_env", lambda *_args, **_kw: {
        "BLADE_API_TOKEN": "new-token", "BLADE_SESSION_ID": "s1",
    })
    key = bytes(range(32))
    runtime_env = {"API_KEY": "same-run-secret", "seat_ip": "192.0.2.4",
                   "BLADE_API_TOKEN": "must-not-replace-token",
                   "BLADE_INTERNAL_APP_BIN": "/app/bin"}
    encrypted = encrypt_runtime_env(key, "s1", "r1", runtime_env)
    db = SimpleNamespace(get_env_bucket=lambda *_: {"PATH": "/usr/bin"})
    for stale in ({}, {"API_KEY": "wrong-run", "stale": "must-not-leak"}):
        engine = SimpleNamespace(
            _resolve_session_user_id=lambda _: "alice",
            get_session=lambda _: SimpleNamespace(user_id="alice", session_env={}),
        )
        resolver = deps._make_env_resolver(db, SimpleNamespace(get=lambda _: stale), engine)
        engine.chat_orchestrator = SimpleNamespace(_env_resolver=resolver)
        lookup = internal_runner.ToolEnvLookup(
            session_id="s1", user_id="alice",
            runtime_env=decrypt_runtime_env(key, "s1", "r1", encrypted),
        )
        import asyncio
        env = asyncio.run(internal_runner.resolve_tool_env(lookup, engine=engine))["env"]
        assert env["API_KEY"] == "same-run-secret"
        assert env["seat_ip"] == "192.0.2.4"
        assert env["PATH"] == "/app/bin:/usr/bin"
        assert env["BLADE_API_TOKEN"] == "new-token"
        assert "stale" not in env
        assert "BLADE_INTERNAL_APP_BIN" not in env


@pytest.mark.parametrize("explicit", [False, True], ids=["omitted", "empty"])
def test_tool_env_omitted_reads_store_but_empty_does_not(monkeypatch, explicit):
    import asyncio
    from types import SimpleNamespace

    from blade_agent.server import deps
    from blade_agent.server.routes import internal_runner

    monkeypatch.setattr(deps, "compose_blade_cli_env", lambda *_args, **_kw: {})
    engine = SimpleNamespace(
        _resolve_session_user_id=lambda _: "alice",
        get_session=lambda _: SimpleNamespace(user_id="alice", session_env={}),
    )
    resolver = deps._make_env_resolver(
        SimpleNamespace(get_env_bucket=lambda *_: {}),
        SimpleNamespace(get=lambda _: {"stored": "original-runtime"}), engine,
    )
    engine.chat_orchestrator = SimpleNamespace(_env_resolver=resolver)
    fields = {"runtime_env": {}} if explicit else {}
    lookup = internal_runner.ToolEnvLookup(session_id="s1", user_id="alice", **fields)
    env = asyncio.run(internal_runner.resolve_tool_env(lookup, engine=engine))["env"]
    assert env.get("stored") == (None if explicit else "original-runtime")
