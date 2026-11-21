"""The authoritative RunSpec query synchronizes resources before freezing a run."""
from __future__ import annotations

import asyncio
import io
import json
import threading
import time
import zipfile
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from blade_agent.host.resources.hooks import discover_hook_files
from blade_agent.host.resources.hub import InstalledItem
from blade_agent.host.resources.store import ResourceStore
from blade_agent.host.sessions import SessionManager
from blade_agent.server import deps
from blade_agent.server.routes import internal_runner
from blade_agent.server.runner_dispatch import ChatInput
from tests._helpers.history import bind_offline_history
from tests._helpers.replay import make_context_engine, bind_query_sandbox


def _hook_package(command: str) -> bytes:
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w") as package:
        package.writestr("hook.json", json.dumps({
            "name": "guard",
            "hooks": {"PreToolUse": [{"matcher": "Bash", "hooks": [{"command": command}]}]},
        }))
    return output.getvalue()


@pytest.fixture
def query_engine(tmp_path, monkeypatch, offline_model_metadata):
    manager = SessionManager(tmp_path / "workspace", default_model="test-model")
    bind_offline_history(manager)
    manager.create_session("s1", "task", user_id="alice")
    engine = make_context_engine(tmp_path, manager)
    bind_query_sandbox(engine, monkeypatch)
    engine._resources._go_plugins = SimpleNamespace(installed=AsyncMock(), package=AsyncMock())
    monkeypatch.setattr(deps, "_api_key_store", None)
    return engine


def _lookup(*, resume=False):
    return internal_runner.RunLookup(
        session_id="s1", user_id="alice", resume=resume,
        registry_token="request-scoped-fixture-token", input=ChatInput(message="hello"),
    )


@pytest.mark.asyncio
async def test_replay_prepares_tools_without_model_access(query_engine, monkeypatch):
    engine = query_engine
    engine.session_manager.update_replay_state("s1", {"status": "replay"})

    async def skip_sync(_session_id):
        return None

    def unavailable_model(*args, **kwargs):
        raise AssertionError("tool-only replay must not resolve a model profile")

    monkeypatch.setattr(engine, "_pre_chat_resource_sync", skip_sync)
    monkeypatch.setattr(internal_runner, "resolve_user_model_profile", unavailable_model)
    lookup = internal_runner.PrepareLookup.model_validate(_lookup().model_dump(exclude_unset=True))
    lookup.input = lookup.input.model_copy(update={"start_reason": "replay"})
    prepared = await internal_runner.prepare_run(lookup, None, engine)
    assert prepared["spec"]["tools"]
    assert prepared["spec"]["provider"] is None
    assert set(prepared["credential"]) == {"blade_api_token"}
    assert "atoms" not in prepared


@pytest.mark.asyncio
@pytest.mark.parametrize("old_hook", [False, True], ids=["new-session", "updated-hook"])
async def test_first_run_query_syncs_hooks_before_building_real_spec(
    query_engine, monkeypatch, old_hook,
):
    engine = query_engine
    store = engine._resources.store_for("s1")
    if old_hook:
        cached = store.cache_put("hooks", "guard", "old", _hook_package("echo old"))
        store.install("hooks", "guard", "old", cached)
    seen_tokens = []

    class Hub:
        async def installed(self):
            return [InstalledItem("hooks", "guard", "new", {})]

        async def download(self, kind, name):
            assert (kind, name) == ("hooks", "guard")
            return _hook_package("exit 2")

    def client(token):
        seen_tokens.append(token)
        return Hub()

    monkeypatch.setattr(engine._resources.sync, "_client_factory", client)
    loop = asyncio.get_running_loop()
    loop_thread = threading.get_ident()
    cleaned = []
    original_cleanup = ResourceStore.cleanup_stray
    original_store_for = engine._resources.sync._store_for
    def resolve_store(session_id):
        assert threading.get_ident() != loop_thread, "resource path queries blocked the event loop"
        return original_store_for(session_id)
    monkeypatch.setattr(engine._resources.sync, "_store_for", resolve_store)

    def cleanup(store):
        assert threading.get_ident() != loop_thread
        responsive = threading.Event()
        loop.call_soon_threadsafe(responsive.set)
        assert responsive.wait(1), "resource disk IO blocked the query event loop"
        cleaned.append(True)
        return original_cleanup(store)

    monkeypatch.setattr(ResourceStore, "cleanup_stray", cleanup)
    snapshots = []
    original_spec = internal_runner._run_spec_and_prompt

    def build_spec(engine, lookup, resolved_input=None):
        assert threading.get_ident() != loop_thread
        snapshots.append(discover_hook_files(engine._resources.store_for(lookup.session_id)))
        return original_spec(engine, lookup, resolved_input)

    monkeypatch.setattr(internal_runner, "_run_spec_and_prompt", build_spec)
    try:
        prepared = await internal_runner.prepare_run(internal_runner.PrepareLookup.model_validate(_lookup().model_dump(exclude_unset=True)), None, engine)
        spec = prepared["spec"]
        hooks = {"configs": prepared["configs"]}
        assert set(prepared) == {"spec", "credential", "env", "configs", "atoms", "contexts_frozen", "history_version"}
        assert prepared["history_version"] == engine.session_manager.prepare_history_store("s1").fingerprint
        assert "credential" not in spec and "env" not in spec
        assert spec["session_id"] == "s1" and spec["tools"] and spec["system_prompt"]
        assert snapshots == [hooks["configs"]]
        assert hooks["configs"][0]["hooks"]["PreToolUse"][0]["hooks"] == [{"command": "exit 2"}]
        assert store.get("hooks", "guard").digest == "new"
        assert seen_tokens == ["request-scoped-fixture-token"] and cleaned
        assert "request-scoped-fixture-token" not in json.dumps(spec)
        await internal_runner.get_run_spec(_lookup(resume=True), None, engine)
        assert seen_tokens == ["request-scoped-fixture-token"], "handoff must not refresh frozen resources"

        def unused_hooks(_store):
            raise AssertionError("manual compaction must not discover hooks")

        async def unused_context(*args, **kwargs):
            raise AssertionError("manual compaction must work without Context sources")

        monkeypatch.setattr(internal_runner, "discover_hook_files", unused_hooks)
        monkeypatch.setattr(internal_runner, "load_context_atoms", unused_context)
        manual = internal_runner.PrepareLookup.model_validate(_lookup().model_dump(exclude_unset=True))
        manual.input = manual.input.model_copy(update={"start_reason": "manual-compaction"})
        prepared = await internal_runner.prepare_run(manual, None, engine)
        assert prepared["spec"]["start_reason"] == "manual-compaction"
        assert set(prepared) == {"spec", "credential", "env", "history_version"}
        assert prepared["history_version"] == engine.session_manager.prepare_history_store("s1").fingerprint
    finally:
        await engine._resources.sync.cancel("s1")


@pytest.mark.asyncio
async def test_first_run_query_keeps_three_second_bound_and_background_sync(query_engine, monkeypatch):
    engine = query_engine
    entered, release = asyncio.Event(), asyncio.Event()

    class SlowHub:
        async def installed(self):
            entered.set()
            await release.wait()
            return []

    monkeypatch.setattr(engine._resources.sync, "_client_factory", lambda _token: SlowHub())
    started = time.monotonic()
    query = asyncio.create_task(internal_runner.get_run_spec(_lookup(), None, engine))
    try:
        await asyncio.wait_for(entered.wait(), timeout=1)
        assert not query.done()
        spec = await asyncio.wait_for(query, timeout=5)
        assert 2.8 <= time.monotonic() - started < 5
        assert spec["session_id"] == "s1"
        background = engine._resources.sync.state("s1").task
        assert background is not None and not background.done()
        release.set()
        assert await asyncio.wait_for(background, timeout=1)
    finally:
        release.set()
        if not query.done():
            query.cancel()
        await asyncio.gather(query, return_exceptions=True)
        await engine._resources.sync.cancel("s1")


@pytest.mark.asyncio
async def test_successful_sync_is_shared_with_another_worker(query_engine, monkeypatch):
    from blade_agent.host.resources.sync import AccountSync
    engine = query_engine
    sync = engine._resources.sync
    class Hub:
        async def installed(self): return []
    monkeypatch.setattr(sync, "_client_factory", lambda _token: Hub())
    # Use the same request-scoped registry credential as real preparation.
    from blade_agent.host.run_credentials import scoped_run_registry_token
    with scoped_run_registry_token("s1", "token"):
        assert await sync.run_now("s1")
    second = AccountSync(sync._store_for, sync._token_for)
    assert second.state("s1").last_run == 0.0
    assert await second.initialized("s1")


@pytest.mark.asyncio
async def test_shared_home_instruction_changes_are_visible_on_each_prepare(query_engine, monkeypatch):
    from tests._helpers.latency import bind_shared_instruction_home
    engine = query_engine
    home = bind_shared_instruction_home(engine, monkeypatch, "s1", "alice")
    monkeypatch.setattr(engine, "_pre_chat_resource_sync", AsyncMock())
    path = home / ".agents" / "AGENTS.md"
    lookup = internal_runner.PrepareLookup.model_validate(_lookup().model_dump(exclude_unset=True))
    for text in ("Shared instruction before", "Shared instruction after"):
        path.write_text(text, encoding="utf-8")
        result = await internal_runner.prepare_run(lookup, None, engine)
        atom = next(item for item in result["atoms"] if item["name"] == "agent-instructions-home")
        assert atom["status"] == "present"
        assert text in atom["value"]["content"]
