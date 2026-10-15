"""Configuration upgrade invariants with real durable sessions and packages."""

from __future__ import annotations

import asyncio
import json
import shutil
import threading
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from blade_agent.host import Engine, EngineConfig
from blade_agent.host.solutions import BuiltinSolutionRef, SessionSolutionIdentity
from blade_agent.server import deps
from blade_agent.server.routes import internal_runner
from blade_agent.server.routes import session_configuration as config
from tests.test_host_sessions import _make_engine
from tests._helpers.history import bind_offline_history

pytestmark = pytest.mark.usefixtures("offline_model_http")


def _package(
    root: Path, version: str, prompt: str, skills: tuple[str, ...] = ("report",)
) -> Path:
    root = root / "upgrade-demo"
    role = root / "roles" / "main"
    role.mkdir(parents=True)
    (root / "solution.yaml").write_text(
        f"id: upgrade-demo\nname: Upgrade Demo\nmanifest_version: 3\nversion: {version}\n"
        "layout_type: default\nroles: [main]\n",
        encoding="utf-8",
    )
    (role / "role.yaml").write_text(
        f"id: main\nname: Main\nversion: {version}\nlocal_skills: {json.dumps(list(skills))}\n",
        encoding="utf-8",
    )
    (role / "AGENTS.md.j2").write_text(prompt, encoding="utf-8")
    for name in skills:
        skill = root / "skills" / name
        skill.mkdir(parents=True)
        (skill / "SKILL.md").write_text(
            f"---\nname: {name}\ndescription: Report\n---\n{prompt}\n", encoding="utf-8"
        )
    return root


@pytest.fixture
def session(tmp_path, monkeypatch):
    engine = _make_engine(tmp_path)
    # Configuration tests read the host-owned Solution snapshot; they do not
    # start a user sandbox or discover its Home/Workspace instructions.
    monkeypatch.setattr(engine, "_instruction_runtime_for_session", lambda _: None)
    bind_offline_history(engine.session_manager)
    package = engine.solution_registry.load_from_dir(
        _package(tmp_path / "old", "1.0.0", "OLD_ROLE_RULE")
    )
    sid = engine.create_session(
        "upgrade", user_id="alice", session_solution=package, biz_role_id="main"
    )
    monkeypatch.setattr(
        deps, "get_session_runtime_index", lambda: SimpleNamespace(get=lambda _: None, get_including_closed=lambda _: None)
    )
    monkeypatch.setattr(deps, "get_engine", lambda: engine)
    return engine, sid


def _payload(engine, sid, package: Path, **fields):
    asset = engine.session_asset_store._upload_solution_files_sync(
        "alice",
        [
            (path.relative_to(package).as_posix(), path.read_text())
            for path in package.rglob("*")
            if path.is_file()
        ],
    )
    return {
        "session_id": sid,
        "user_id": "alice",
        "configuration": {
            "version": "pa-v2",
            "session_solution_asset_id": asset.asset_id,
            **fields,
        },
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("entry", ["read", "upgrade"])
async def test_configuration_restores_home_in_a_cold_worker(
    session, tmp_path, monkeypatch, entry
):
    engine, sid = session
    manager = engine.session_manager
    home = tmp_path / "cloud-home"
    runtime = home / ".blade" / "runtime" / sid
    runtime.parent.mkdir(parents=True)
    shutil.move(str(manager.runtime_state_dir(sid)), runtime)
    manager._user_home_paths.clear()
    engine._session_local_solutions.clear()
    calls = []
    loop_thread = threading.get_ident()

    def resolve_home(info):
        assert info.user_id == "alice"
        calls.append(threading.get_ident())
        return home

    monkeypatch.setattr(engine, "_resolve_user_home_host_path", resolve_home)
    if entry == "read":
        await asyncio.to_thread(config.read_configuration, engine, sid, "alice")
        await asyncio.to_thread(engine.get_session_solution, sid)
    else:
        target = _package(tmp_path / "target", "2.0.0", "NEW_ROLE_RULE")
        await config.upgrade_configuration_owned(engine, _payload(engine, sid, target))
        assert engine.get_session_solution(sid).version == "2.0.0"
    assert manager.sandbox_skill_root(sid) == runtime / "skills"
    assert (runtime / "skills" / "report" / "SKILL.md").is_file()
    assert len(calls) == 1, "The resolved Home must be reused in the same worker"
    assert calls[0] != loop_thread, "Home resolution must not block the event loop"


@pytest.mark.asyncio
async def test_upgrade_preserves_history_user_skills_and_next_run_configuration(
    session, tmp_path, monkeypatch
):
    engine, sid = session
    manager = engine.session_manager
    history = manager.history_dir(sid) / "session.jsonl"
    # Durable old conversation and compaction are preserved byte-for-byte.
    with history.open("a", encoding="utf-8") as file:
        file.write(
            json.dumps(
                {
                    "kind": "message",
                    "id": "user",
                    "message": {"role": "user", "content": "old work"},
                }
            )
            + "\n"
        )
        file.write(
            json.dumps(
                {
                    "kind": "compaction",
                    "id": "summary",
                    "parent_id": "user",
                    "message": {
                        "role": "user",
                        "content": "<compaction-summary>old work</compaction-summary>",
                    },
                }
            )
            + "\n"
        )
    history_before = history.read_bytes()
    workspace = manager.sandbox_workspace_for_session(sid)
    workspace.mkdir(parents=True, exist_ok=True)
    user_file = workspace / "budget.txt"
    user_file.write_text("user data")
    user_skill = manager.sandbox_skill_root(sid) / "user-skill" / "SKILL.md"
    user_skill.parent.mkdir()
    user_skill.write_text("user skill")
    package = _package(tmp_path / "new", "2.0.0", "NEW_ROLE_RULE", ("report", "audit"))
    monkeypatch.setattr(config, "validate_model_selection", lambda value, _: value)
    discovery = AsyncMock(
        return_value={"pa": {"tools": [{"name": "send_user_message"}]}}
    )
    monkeypatch.setattr(config, "discover_session_mcp_catalog", discovery)
    payload = _payload(
        engine,
        sid,
        package,
        model="test-model",
        disable_tools=["builtin:Write"],
        enable_thinking=False,
        memory_enabled=False,
        env={"BUSINESS": "finance"},
        skip_confirmations=True,
        compaction_ratio=0.6,
        mcp_sources=[
            {
                "id": "pa",
                "url": "https://example.com/mcp",
                "bearer_token": "private-token",
                "include_tools": ["send_user_message"],
            }
        ],
    )
    result = await config.upgrade_configuration_owned(engine, payload)
    assert result["revision"] == 1 and result["version"] == "pa-v2"
    assert "private-token" not in json.dumps(result)
    assert result["configuration"]["env"] == {"BUSINESS": "finance"}
    assert manager.get_session_config(sid).enable_thinking is False
    assert engine.get_session(sid).memory_enabled is False
    assert manager.skip_confirmations(sid)
    assert history.read_bytes() == history_before
    assert (
        user_file.read_text() == "user data" and user_skill.read_text() == "user skill"
    )
    assert (
        "NEW_ROLE_RULE"
        in (manager.sandbox_skill_root(sid) / "report" / "SKILL.md").read_text()
    )
    assert (manager.sandbox_skill_root(sid) / "audit" / "SKILL.md").is_file()
    assert manager.read_session_setup_snapshot(sid)["prompt_source"] == "NEW_ROLE_RULE"
    # Same target is a no-op, even when caller retries with its original CAS.
    payload["configuration"]["expected_revision"] = 0
    assert (await config.upgrade_configuration_owned(engine, payload))["revision"] == 1
    assert discovery.await_count == 0
    assert manager.read_mcp_catalog(sid) == {}
    payload["configuration"]["skip_confirmations"] = False
    with pytest.raises(HTTPException) as conflict:
        await config.upgrade_configuration_owned(engine, payload)
    assert conflict.value.status_code == 409
    # The real runner query sees the new rules, not only the saved package.
    lookup = internal_runner.RunLookup(
        session_id=sid, user_id="alice", input=internal_runner.ChatInput(message="next")
    )
    atoms = await internal_runner.load_context_atoms(lookup, engine=engine)
    role = next(
        atom for atom in atoms["atoms"] if atom["name"] == "agent-instructions-solution"
    )
    assert role["status"] == "present"
    assert "NEW_ROLE_RULE" in str(role["value"]["content"])
    assert "OLD_ROLE_RULE" not in str(role["value"]["content"])
    assert not role["value"]["source"]["data"].get("replace_previous", False)
    fresh = engine.create_session(
        "fresh",
        user_id="alice",
        biz_role_id="main",
        session_solution=engine.solution_registry.load_from_dir(package),
        model="test-model",
        enable_thinking=False,
        memory_enabled=False,
        session_env={"BUSINESS": "finance"},
        disable_tools=["builtin:Write"],
        skip_confirmations=True,
        compaction_ratio=0.6,
        mcp_sources=[
            {key: value for key, value in source.items() if key != "credential_revoked"}
            for source in manager.read_mcp_sources(sid, include_credentials=True)
        ],
        mcp_catalog=manager.read_mcp_catalog(sid),
    )
    assert (
        config.read_configuration(engine, fresh, "alice")["configuration"]
        == result["configuration"]
    )


@pytest.mark.asyncio
async def test_failed_sql_commit_rolls_back_every_configuration_resource(
    session, tmp_path, monkeypatch
):
    engine, sid = session
    manager = engine.session_manager
    manager.save_mcp_sources(
        sid,
        [{"id": "old", "url": "https://old.example/mcp", "bearer_token": "old-secret"}],
    )
    old = config.read_configuration(engine, sid, "alice")
    payload = _payload(
        engine,
        sid,
        _package(tmp_path / "new", "2.0.0", "NEW_ROLE_RULE"),
        memory_enabled=False,
        mcp_sources=[],
        skip_confirmations=True,
        enable_thinking=False,
    )
    worker = Engine(
        workspace_path=manager.workspace,
        config=EngineConfig(
            model="test-model", api_key="test-key", base_url="http://example.com"
        ),
    )

    entered, read_started = asyncio.Event(), asyncio.Event()
    release = threading.Event()
    loop = asyncio.get_running_loop()

    def fail_sql(*_):
        loop.call_soon_threadsafe(entered.set)
        assert release.wait(2), "reader blocked the event loop"
        raise RuntimeError("SQL unavailable")

    def read_other_worker():
        loop.call_soon_threadsafe(read_started.set)
        return worker.get_session_solution(sid)

    monkeypatch.setattr(manager.index, "update_configuration", fail_sql)
    upgrading = asyncio.create_task(config.upgrade_configuration_owned(engine, payload))
    await asyncio.wait_for(entered.wait(), timeout=2)
    reading = asyncio.create_task(asyncio.to_thread(read_other_worker))
    await asyncio.wait_for(read_started.wait(), timeout=2)
    try:
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(asyncio.shield(reading), timeout=0.05)
    finally:
        release.set()
    with pytest.raises(RuntimeError, match="SQL unavailable"):
        await upgrading
    assert "OLD_ROLE_RULE" in (await reading).role("main").compiled_template.render()
    assert config.read_configuration(engine, sid, "alice") == old
    assert config._metadata(manager, sid)["publication_generation"] == 2
    assert (
        "OLD_ROLE_RULE"
        in worker.get_session_solution(sid).role("main").compiled_template.render()
    )

    assert (
        manager.read_mcp_sources(sid, include_credentials=True)[0]["bearer_token"]
        == "old-secret"
    )
    assert manager.read_session_setup_snapshot(sid)["prompt_source"] == "OLD_ROLE_RULE"
    assert (
        "OLD_ROLE_RULE"
        in (manager.sandbox_skill_root(sid) / "report" / "SKILL.md").read_text()
    )


@pytest.mark.asyncio
async def test_invalid_mcp_and_user_skill_collision_leave_old_configuration(
    session, tmp_path, monkeypatch
):
    engine, sid = session
    old = config.read_configuration(engine, sid, "alice")
    payload = _payload(
        engine,
        sid,
        _package(tmp_path / "new", "2.0.0", "NEW_ROLE_RULE", ("audit",)),
        memory_enabled=False,
        mcp_sources=[{"id": "bad", "url": "https://bad.example/mcp", "exposure": "eager"}],
    )
    monkeypatch.setattr(
        config,
        "discover_session_mcp_catalog",
        AsyncMock(side_effect=ValueError("unavailable")),
    )
    with pytest.raises(HTTPException) as failed:
        await config.upgrade_configuration_owned(engine, payload)
    assert failed.value.status_code == 502
    assert config.read_configuration(engine, sid, "alice") == old
    payload["configuration"].pop("mcp_sources")
    payload["configuration"]["biz_role_id"] = "missing"
    with pytest.raises(HTTPException) as invalid_role:
        await config.upgrade_configuration_owned(engine, payload)
    assert invalid_role.value.status_code == 422
    assert config.read_configuration(engine, sid, "alice") == old
    payload["configuration"].pop("biz_role_id")
    skill = engine.session_manager.sandbox_skill_root(sid) / "audit" / "SKILL.md"
    skill.parent.mkdir()
    skill.write_text("user owned")
    with pytest.raises(HTTPException) as collision:
        await config.upgrade_configuration_owned(engine, payload)
    assert collision.value.status_code == 422
    assert skill.read_text() == "user owned"
    assert config.read_configuration(engine, sid, "alice") == old
    manifest = engine.session_manager.sandbox_skill_root(sid) / ".sources.json"
    external = tmp_path / "external-manifest.json"
    original_manifest = manifest.read_bytes()
    external.write_bytes(original_manifest)
    manifest.unlink()
    manifest.symlink_to(external)
    with pytest.raises(HTTPException) as linked_manifest:
        await config.upgrade_configuration_owned(engine, payload)
    assert linked_manifest.value.status_code == 422
    assert manifest.is_symlink()
    assert external.read_bytes() == original_manifest
    assert config.read_configuration(engine, sid, "alice") == old


@pytest.mark.asyncio
async def test_partial_update_clear_and_cross_worker_cache(session, tmp_path):
    engine, sid = session
    # Second worker has already cached the old immutable Solution.
    worker = Engine(
        workspace_path=engine.session_manager.workspace,
        config=EngineConfig(
            model="test-model", api_key="test-key", base_url="http://example.com"
        ),
    )
    assert (
        "OLD_ROLE_RULE"
        in worker.get_session_solution(sid).role("main").compiled_template.render()
    )
    assert [
        skill.dir_name
        for skill in worker.skill_registry.get_session_skills(
            worker.session_manager.sandbox_skill_root(sid)
        )
    ] == ["report"]
    payload = _payload(
        engine, sid, _package(tmp_path / "new", "2.0.0", "NEW_ROLE_RULE", ("audit",))
    )
    await config.upgrade_configuration_owned(engine, payload)
    assert (
        "NEW_ROLE_RULE"
        in worker.get_session_solution(sid).role("main").compiled_template.render()
    )
    assert [
        skill.dir_name
        for skill in worker.skill_registry.get_session_skills(
            worker.session_manager.sandbox_skill_root(sid)
        )
    ] == ["audit"]
    assert not (engine.session_manager.sandbox_skill_root(sid) / "report").exists()
    result = await config.upgrade_configuration_owned(
        engine,
        {
            "session_id": sid,
            "user_id": "alice",
            "configuration": {
                "version": "pa-v3",
                "expected_revision": 1,
                "mcp_sources": [],
                "disable_tools": [],
                "env": {},
                "enable_thinking": None,
                "compaction_ratio": None,
            },
        },
    )
    assert result["revision"] == 2
    assert result["configuration"]["solution_version"] == "2.0.0"
    assert result["configuration"]["enable_thinking"] is None
    assert result["configuration"]["mcp_sources"] == []
    assert (
        "NEW_ROLE_RULE"
        in engine.session_manager.read_session_setup_snapshot(sid)["prompt_source"]
    )


def test_public_api_rejects_unauthorized_runtime_and_unknown_fields(
    session, monkeypatch
):
    engine, sid = session
    app = FastAPI()
    app.include_router(config.router)
    app.dependency_overrides[deps.get_current_auth] = lambda: SimpleNamespace(
        user_id="mallory"
    )
    with TestClient(app) as client:
        assert client.get(f"/api/sessions/{sid}/configuration").status_code == 403
        assert (
            client.patch(
                f"/api/sessions/{sid}/configuration", json={"version": "v2"}
            ).status_code
            == 403
        )
        app.dependency_overrides[deps.get_current_auth] = lambda: SimpleNamespace(
            user_id="alice", token=""
        )
        assert (
            client.patch(
                f"/api/sessions/{sid}/configuration",
                json={"version": "v2", "runtime_type": "sandbox"},
            ).status_code
            == 422
        )
        monkeypatch.setattr(
            deps,
            "get_session_runtime_index",
            lambda: SimpleNamespace(
                get_including_closed=lambda _: SimpleNamespace(runtime_type="daemon")
            ),
        )
        assert client.get(f"/api/sessions/{sid}/configuration").status_code == 422
        assert (
            client.patch(
                f"/api/sessions/{sid}/configuration", json={"version": "v2"}
            ).status_code
            == 422
        )


@pytest.mark.asyncio
async def test_upgrade_commit_does_not_block_event_loop(session, monkeypatch):
    engine, sid = session
    entered = asyncio.Event()
    release = threading.Event()
    loop = asyncio.get_running_loop()
    original = engine.session_manager.index.update_configuration

    def blocked_commit(*args):
        loop.call_soon_threadsafe(entered.set)
        assert release.wait(2), "event loop could not release the worker"
        return original(*args)

    monkeypatch.setattr(
        engine.session_manager.index, "update_configuration", blocked_commit
    )
    task = asyncio.create_task(
        config.upgrade_configuration_owned(
            engine,
            {
                "session_id": sid,
                "user_id": "alice",
                "configuration": {"version": "v2", "memory_enabled": False},
            },
        )
    )
    try:
        await asyncio.wait_for(entered.wait(), timeout=2)
        assert not task.done()
        release.set()
        assert (await task)["configuration"]["memory_enabled"] is False
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)


@pytest.mark.asyncio
async def test_upgrade_uses_owner_credentials_for_hub_visibility(session, monkeypatch):
    engine, sid = session
    old = config.read_configuration(engine, sid, "alice")
    from blade_agent.host.solutions.remote_sync import SolutionNotVisibleError
    from blade_agent.server.routes import sessions

    monkeypatch.setattr(
        sessions, "_registry_token", AsyncMock(side_effect=lambda auth: auth.token)
    )

    def inaccessible_solution(_ref, *, viewer_token):
        assert viewer_token == "alice-viewer-token"
        raise SolutionNotVisibleError("当前用户无法读取方案")

    monkeypatch.setattr(engine, "solution_for_new_session", inaccessible_solution)
    with pytest.raises(HTTPException) as invisible:
        await config.upgrade_configuration_owned(
            engine,
            {
                "session_id": sid,
                "user_id": "alice",
                "registry_token": "alice-viewer-token",
                "configuration": {
                    "version": "private-v2",
                    "solution_ref": {
                        "source": "hub",
                        "org": "other",
                        "name": "private",
                    },
                },
            },
        )
    assert invisible.value.status_code == 404
    assert config.read_configuration(engine, sid, "alice") == old


@pytest.mark.asyncio
async def test_role_only_upgrade_respects_formal_role_whitelist(
    session, monkeypatch, tmp_path
):
    from blade_agent.server.routes import sessions

    engine, sid = session
    solution = engine.solution_registry.load_from_dir(
        tmp_path / "old" / "upgrade-demo",
        solution_ref=BuiltinSolutionRef(name="upgrade-demo"),
    )
    monkeypatch.setitem(engine.solution_registry._solutions, "upgrade-demo", solution)
    engine.replace_session_solution_snapshot(
        sid,
        solution,
        solution_identity=SessionSolutionIdentity.from_source_ref(
            BuiltinSolutionRef(name="upgrade-demo")
        ),
        biz_role_id="main",
    )
    engine._session_local_solutions.pop(sid, None)
    old = config.read_configuration(engine, sid, "alice")
    monkeypatch.setattr(
        sessions,
        "get_user_db",
        lambda: SimpleNamespace(get_biz_role_whitelist=lambda _user, _solution: []),
    )
    with pytest.raises(HTTPException) as denied:
        await config.upgrade_configuration_owned(
            engine,
            {
                "session_id": sid,
                "user_id": "alice",
                "configuration": {
                    "version": "role-v2",
                    "biz_role_id": "main",
                    "memory_enabled": False,
                },
            },
        )
    assert denied.value.status_code == 403
    assert config.read_configuration(engine, sid, "alice") == old
    monkeypatch.setattr(
        sessions,
        "get_user_db",
        lambda: SimpleNamespace(
            get_biz_role_whitelist=lambda _user, _solution: ["main"]
        ),
    )
    applied = await config.upgrade_configuration_owned(
        engine,
        {
            "session_id": sid,
            "user_id": "alice",
            "configuration": {
                "version": "role-v2",
                "biz_role_id": "main",
                "memory_enabled": False,
            },
        },
    )
    assert applied["configuration"]["biz_role_id"] == "main"
    assert applied["configuration"]["memory_enabled"] is False


@pytest.mark.asyncio
async def test_refresh_cannot_replace_catalog_from_upgraded_sources(
    session, monkeypatch
):
    from blade_agent.server.routes import sessions

    engine, sid = session
    manager = engine.session_manager
    manager.save_mcp_sources(
        sid, [{"id": "pa", "url": "https://old.example/mcp", "bearer_token": "old", "exposure": "eager"}]
    )
    entered, release = asyncio.Event(), asyncio.Event()
    new_catalog = {
        "pa": {"tools": [{"name": "new_tool", "inputSchema": {"type": "object"}}]}
    }

    async def old_discovery(sources, *, user_id=""):
        assert sources[0]["url"] == "https://old.example/mcp"
        entered.set()
        await release.wait()
        return {"pa": {"tools": [{"name": "old_tool"}]}}

    monkeypatch.setattr(sessions, "get_engine", lambda: engine)
    monkeypatch.setattr(sessions, "discover_session_mcp_catalog", old_discovery)
    monkeypatch.setattr(
        config, "discover_session_mcp_catalog", AsyncMock(return_value=new_catalog)
    )
    refresh = asyncio.create_task(sessions.refresh_session(sid, user_id="alice"))
    try:
        await asyncio.wait_for(entered.wait(), timeout=2)
        await config.upgrade_configuration_owned(
            engine,
            {
                "session_id": sid,
                "user_id": "alice",
                "configuration": {
                    "version": "mcp-v2",
                    "mcp_sources": [
                        {
                            "id": "pa",
                            "url": "https://new.example/mcp",
                            "bearer_token": "new",
                            "exposure": "eager",
                        }
                    ],
                },
            },
        )
        release.set()
        with pytest.raises(HTTPException) as stale:
            await refresh
        assert stale.value.status_code == 409
        assert manager.read_mcp_catalog(sid) == new_catalog
    finally:
        release.set()
        await asyncio.gather(refresh, return_exceptions=True)


@pytest.mark.asyncio
async def test_formal_solution_role_lookup_does_not_block_event_loop(
    session, monkeypatch
):
    from blade_agent.server.routes import sessions

    engine, sid = session
    solution = engine.get_session_solution(sid)
    solution = engine.solution_registry.load_snapshot(
        solution.id,
        solution.source_dir,
        skill_registry=engine.skill_registry,
        solution_ref=BuiltinSolutionRef(name="upgrade-demo"),
    )
    monkeypatch.setitem(engine.solution_registry._solutions, "upgrade-demo", solution)
    entered = asyncio.Event()
    release = threading.Event()
    loop = asyncio.get_running_loop()

    def role_lookup(*_args):
        loop.call_soon_threadsafe(entered.set)
        assert release.wait(2), "role lookup blocked the event loop"
        return "main"

    monkeypatch.setattr(sessions, "_validate_formal_solution_role", role_lookup)
    monkeypatch.setattr(
        engine,
        "reload_solution_registry",
        lambda: SimpleNamespace(get=lambda _name: solution),
    )
    upgrading = asyncio.create_task(
        config.upgrade_configuration_owned(
            engine,
            {
                "session_id": sid,
                "user_id": "alice",
                "configuration": {
                    "version": "formal-v2",
                    "solution_ref": {"source": "builtin", "name": "upgrade-demo"},
                },
            },
        )
    )
    try:
        await asyncio.wait_for(entered.wait(), timeout=2)
        assert not upgrading.done()
        release.set()
        assert (await upgrading)["version"] == "formal-v2"
    finally:
        release.set()
        await asyncio.gather(upgrading, return_exceptions=True)


@pytest.mark.asyncio
async def test_upgrade_to_empty_role_emits_absent_solution_context(session, tmp_path):
    engine, sid = session
    await config.upgrade_configuration_owned(
        engine, _payload(engine, sid, _package(tmp_path / "empty-role", "2.0.0", ""))
    )
    atoms = await internal_runner.load_context_atoms(
        internal_runner.RunLookup(
            session_id=sid,
            user_id="alice",
            input=internal_runner.ChatInput(message="next"),
        ),
        engine=engine,
    )
    role = next(
        atom for atom in atoms["atoms"] if atom["name"] == "agent-instructions-solution"
    )
    assert role["status"] == "absent"
    assert (
        engine.session_manager.read_session_setup_snapshot(sid)["prompt_source"] == ""
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "policy",
    ["skill_tools_enabled: false", "layout_type: solution-app", "id: night_build"],
)
async def test_upgrade_rejects_solution_system_prefix_changes(
    session, tmp_path, policy
):
    engine, sid = session
    package = _package(tmp_path / "system-policy", "2.0.0", "NEW_ROLE_RULE")
    manifest = package / "solution.yaml"
    content = manifest.read_text()
    if policy.startswith("layout_type:"):
        content = content.replace("layout_type: default", policy)
    elif policy.startswith("id:"):
        content = content.replace("id: upgrade-demo", policy)
    else:
        content += policy + "\n"
    manifest.write_text(content)
    before = config.read_configuration(engine, sid, "alice")
    with pytest.raises(HTTPException) as rejected:
        await config.upgrade_configuration_owned(
            engine, _payload(engine, sid, package, memory_enabled=False)
        )
    assert rejected.value.status_code == 422
    assert "system 前缀" in rejected.value.detail
    assert config.read_configuration(engine, sid, "alice") == before
    assert (
        engine.session_manager.read_session_setup_snapshot(sid)["prompt_source"]
        == "OLD_ROLE_RULE"
    )


@pytest.mark.asyncio
async def test_superseded_version_retry_cannot_roll_back_configuration(session):
    engine, sid = session
    first = {
        "session_id": sid,
        "user_id": "alice",
        "configuration": {
            "version": "A",
            "memory_enabled": False,
            "env": {"RELEASE": "A"},
        },
    }
    await config.upgrade_configuration_owned(engine, first)
    second = {
        "session_id": sid,
        "user_id": "alice",
        "configuration": {
            "version": "B",
            "memory_enabled": True,
            "env": {"RELEASE": "B"},
        },
    }
    applied = await config.upgrade_configuration_owned(engine, second)
    for retry in (
        first,
        {**first, "configuration": {"version": "A", "memory_enabled": True}},
    ):
        with pytest.raises(HTTPException) as superseded:
            await config.upgrade_configuration_owned(engine, retry)
        assert superseded.value.status_code == 409
        assert config.read_configuration(engine, sid, "alice") == applied
    assert await config.upgrade_configuration_owned(engine, second) == applied
    assert applied["revision"] == 2


@pytest.mark.asyncio
async def test_grouped_session_accepts_custom_solution_and_keeps_group(
    session, tmp_path
):
    from blade_agent.host.sessions.chat_groups import ChatGroupStore

    engine, _ = session
    group = ChatGroupStore(engine.session_manager.workspace).create(
        "alice", "Shared topic"
    )
    sid = engine.create_session("topic", user_id="alice", chat_group_id=group.id)
    before = config.read_configuration(engine, sid, "alice")
    package = _package(tmp_path / "group-upgrade", "2.0.0", "NEW_ROLE_RULE")
    upgraded = await config.upgrade_configuration_owned(
        engine,
        _payload(engine, sid, package, biz_role_id="main", memory_enabled=False),
    )
    assert upgraded["revision"] == before["revision"] + 1
    assert engine.get_session(sid).chat_group_id == group.id
    applied = await config.upgrade_configuration_owned(
        engine,
        {
            "session_id": sid,
            "user_id": "alice",
            "configuration": {"version": "runtime-only", "memory_enabled": False},
        },
    )
    assert applied["configuration"]["memory_enabled"] is False
    assert engine.get_session(sid).chat_group_id == group.id


@pytest.mark.asyncio
async def test_builtin_upgrade_keeps_image_binding(session, monkeypatch):
    from dataclasses import replace
    from blade_agent.server.routes import sessions

    monkeypatch.setattr(
        sessions,
        "get_user_db",
        lambda: SimpleNamespace(
            get_biz_role_whitelist=lambda _user, _solution: ["default"]
        ),
    )

    engine, sid = session
    await config.upgrade_configuration_owned(
        engine,
        {
            "session_id": sid,
            "user_id": "alice",
            "configuration": {
                "version": "builtin-v1",
                "solution_ref": {"source": "builtin", "name": "general_chat"},
                "biz_role_id": "default",
            },
        },
    )
    snapshot = engine.session_manager.blade_meta_dir(sid) / "session-solution"
    assert not snapshot.exists()
    first = engine.get_session_solution(sid)
    await config.upgrade_configuration_owned(
        engine,
        {
            "session_id": sid,
            "user_id": "alice",
            "configuration": {"version": "role-v2", "biz_role_id": "default"},
        },
    )
    assert not snapshot.exists()
    updated = replace(
        first,
        version="next-image",
        roles=tuple(replace(role, version="next-role") for role in first.roles),
    )
    original_get = engine.solution_registry.get
    monkeypatch.setattr(
        engine.solution_registry,
        "get",
        lambda name: updated if name == "general_chat" else original_get(name),
    )
    queried = config.read_configuration(engine, sid, "alice")
    assert queried["configuration"]["solution_version"] == "next-image"
    assert queried["configuration"]["biz_role_version"] == "next-role"
    applied = await config.upgrade_configuration_owned(
        engine,
        {
            "session_id": sid,
            "user_id": "alice",
            "configuration": {"version": "runtime-v3", "memory_enabled": False},
        },
    )
    assert applied["configuration"]["solution_version"] == "next-image"
    assert applied["configuration"]["biz_role_version"] == "next-role"
    assert engine.get_session_solution(sid).version == "next-image"
    assert (
        engine.session_manager.read_session_setup_snapshot(sid)["solution_version"]
        == "next-image"
    )


@pytest.mark.asyncio
async def test_runtime_patch_does_not_resolve_registry_credentials(
    session, monkeypatch
):
    engine, sid = session
    lookup = AsyncMock(side_effect=AssertionError("local update queried OAuth"))
    monkeypatch.setattr(config, "_registry_token", lookup)

    async def request(_operation, payload, **_kwargs):
        return await config.upgrade_configuration_owned(engine, payload)

    monkeypatch.setattr(
        deps, "get_runner_internal_client", lambda: SimpleNamespace(request=request)
    )
    result = await config.update_configuration(
        sid,
        config.UpdateSessionConfigurationRequest(version="local", memory_enabled=False),
        config.AuthenticatedUser(
            user_id="alice", username="", avatar_url=None, token="owner-token"
        ),
    )
    assert result["configuration"]["memory_enabled"] is False
    lookup.assert_not_awaited()


@pytest.mark.asyncio
async def test_solution_staging_does_not_hold_global_mcp_lock(
    session, tmp_path, monkeypatch
):
    from blade_agent.host import _engine_session_create as creation

    engine, sid = session
    loop = asyncio.get_running_loop()
    entered = asyncio.Event()
    release = threading.Event()
    original = creation.materialize_solution_skills

    def staging(**kwargs):
        loop.call_soon_threadsafe(entered.set)
        assert release.wait(2), "staging blocked unrelated MCP operations"
        return original(**kwargs)

    monkeypatch.setattr(creation, "materialize_solution_skills", staging)
    package = _package(tmp_path / "slow-hub", "2.0.0", "NEW_ROLE_RULE")
    task = asyncio.create_task(
        config.upgrade_configuration_owned(engine, _payload(engine, sid, package))
    )

    def unrelated_operation():
        with config.private_file_lock(
            engine.session_manager.resource_meta_dir(sid).parent, "mcp-lifecycle.lock"
        ):
            release.set()

    try:
        await asyncio.wait_for(entered.wait(), 2)
        await asyncio.wait_for(asyncio.to_thread(unrelated_operation), 2)
        assert (await task)["version"] == "pa-v2"
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)


@pytest.mark.asyncio
async def test_solution_files_stay_old_while_waiting_for_publication(
    session, tmp_path, monkeypatch
):
    from contextlib import contextmanager

    engine, sid = session
    loop = asyncio.get_running_loop()
    entered = asyncio.Event()
    original_lock = config.private_file_lock
    root = engine.session_manager.resource_meta_dir(sid)
    setup = engine.session_manager.blade_meta_dir(sid) / "session-setup.json"
    previous = setup.read_bytes()

    @contextmanager
    def observed_lock(directory, name):
        if name == "mcp-lifecycle.lock":
            loop.call_soon_threadsafe(entered.set)
        with original_lock(directory, name):
            yield

    monkeypatch.setattr(config, "private_file_lock", observed_lock)
    package = _package(tmp_path / "waiting-publication", "2.0.0", "NEW_ROLE_RULE")
    payload = _payload(engine, sid, package)
    task = None
    try:
        with original_lock(root.parent, "mcp-lifecycle.lock"):
            task = asyncio.create_task(
                config.upgrade_configuration_owned(engine, payload)
            )
            await asyncio.wait_for(entered.wait(), 2)
            assert setup.read_bytes() == previous
            snapshot = engine.session_manager.blade_meta_dir(sid) / "session-solution"
            assert (
                snapshot / "roles" / "main" / "AGENTS.md.j2"
            ).read_text() == "OLD_ROLE_RULE"
        assert (await task)["version"] == "pa-v2"
    finally:
        if task is not None:
            await asyncio.gather(task, return_exceptions=True)


@pytest.mark.asyncio
async def test_response_read_failure_keeps_committed_solution(
    session, tmp_path, monkeypatch
):
    engine, sid = session
    original = config._configuration
    package = _package(tmp_path / "committed", "2.0.0", "NEW_ROLE_RULE")

    def unavailable(*_args):
        raise OSError("transient response read failure")

    monkeypatch.setattr(config, "_configuration", unavailable)
    payload = _payload(engine, sid, package)
    with pytest.raises(OSError, match="response read"):
        await config.upgrade_configuration_owned(engine, payload)
    monkeypatch.setattr(config, "_configuration", original)
    restored = config.read_configuration(engine, sid, "alice")
    assert restored["version"] == "pa-v2"
    assert restored["revision"] == 1
    assert restored["configuration"]["solution_version"] == "2.0.0"
    assert engine.get_session_solution(sid).version == "2.0.0"
    assert (
        engine.session_manager.read_session_setup_snapshot(sid)["prompt_source"]
        == "NEW_ROLE_RULE"
    )
    assert await config.upgrade_configuration_owned(engine, payload) == restored


def test_closing_runtime_returns_retryable_status_at_public_boundary(
    session, monkeypatch
):
    engine, sid = session

    def closing(_sid):
        return SimpleNamespace(runtime_type="sandbox", runtime_state="closing")

    monkeypatch.setattr(
        deps, "get_session_runtime_index", lambda: SimpleNamespace(get_including_closed=closing)
    )
    app = FastAPI()
    app.include_router(config.router)
    app.dependency_overrides[deps.get_current_auth] = lambda: SimpleNamespace(
        user_id="alice", token=""
    )
    with TestClient(app) as client:
        assert client.get(f"/api/sessions/{sid}/configuration").status_code == 503
        assert (
            client.patch(
                f"/api/sessions/{sid}/configuration", json={"version": "retry"}
            ).status_code
            == 503
        )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "skills", [("report",), ("audit",)], ids=["reuse-path", "replace-path"]
)
async def test_pre_upgrade_manifest_infers_owned_skills(session, tmp_path, skills):
    engine, sid = session
    root = engine.session_manager.sandbox_skill_root(sid)
    (root / ".sources.json").write_text(
        '{"version":1,"synced_from_sources":[]}', encoding="utf-8"
    )
    personal = root / "personal" / "SKILL.md"
    personal.parent.mkdir()
    personal.write_text("USER_SKILL", encoding="utf-8")
    package = _package(tmp_path / "legacy-upgrade", "2.0.0", "NEW_ROLE_RULE", skills)
    await config.upgrade_configuration_owned(engine, _payload(engine, sid, package))
    for name in skills:
        assert "NEW_ROLE_RULE" in (root / name / "SKILL.md").read_text()
    assert (root / "report").exists() == ("report" in skills)
    assert personal.read_text() == "USER_SKILL"
    assert json.loads((root / ".sources.json").read_text())[
        "solution_managed_skills"
    ] == list(skills)


@pytest.mark.parametrize("runtime_type", ["daemon", "native"])
def test_closed_non_sandbox_binding_is_still_rejected(
    session, monkeypatch, runtime_type
):
    _engine, sid = session
    binding = SimpleNamespace(runtime_type=runtime_type, runtime_state="closed")
    monkeypatch.setattr(
        deps,
        "get_session_runtime_index",
        lambda: SimpleNamespace(
            get=lambda _sid: None, get_including_closed=lambda _sid: binding
        ),
    )
    app = FastAPI()
    app.include_router(config.router)
    app.dependency_overrides[deps.get_current_auth] = lambda: SimpleNamespace(
        user_id="alice", token=""
    )
    with TestClient(app) as client:
        assert client.get(f"/api/sessions/{sid}/configuration").status_code == 422
        assert (
            client.patch(
                f"/api/sessions/{sid}/configuration", json={"version": "closed"}
            ).status_code
            == 422
        )
