"""Configuration upgrade invariants with real durable sessions and packages."""

from __future__ import annotations

import asyncio
import json
import shutil
import threading
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import httpx2
import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from blade_agent.host import Engine, EngineConfig
from blade_agent.host.solutions import BuiltinSolutionRef, SessionSolutionIdentity
from blade_agent.host.tool_host import session_mcp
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
    monkeypatch.setattr(engine, "_instruction_runtime_for_session", lambda _: None)
    bind_offline_history(engine.session_manager)
    package = engine.solution_registry.load_from_dir(
        _package(tmp_path / "old", "1.0.0", "OLD_ROLE_RULE")
    )
    sid = engine.create_session(
        "upgrade", user_id="alice", session_solution=package, biz_role_id="main"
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
    payload["configuration"]["expected_revision"] = 0
    assert (await config.upgrade_configuration_owned(engine, payload))["revision"] == 1
    assert discovery.await_count == 0
    assert manager.read_mcp_catalog(sid) == {}
    payload["configuration"]["skip_confirmations"] = False
    with pytest.raises(HTTPException) as conflict:
        await config.upgrade_configuration_owned(engine, payload)
    assert conflict.value.status_code == 409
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
@pytest.mark.parametrize(
    ("response", "status", "discovered_count"),
    [
        (httpx2.Response(200, json={"tools": [{"name": "available", "inputSchema": {"type": "object"}}]}), 422, 1),
        (httpx2.Response(200, json={"tools": []}), 422, 0),
        (httpx2.Response(502), 502, None),
        (httpx2.ReadTimeout("discovery timed out"), 502, None),
        (httpx2.Response(200, text="invalid JSON"), 502, None),
        (httpx2.Response(200, json={"tools": [{"name": "requested", "inputSchema": {"type": "invalid"}}]}), 502, None),
    ],
    ids=["missing-tool", "empty-catalog", "upstream-error", "timeout", "invalid-json", "invalid-schema"],
)
async def test_mcp_discovery_errors_leave_old_configuration(
    session, monkeypatch, caplog, response, status, discovered_count
):
    engine, sid = session
    old = config.read_configuration(engine, sid, "alice")
    endpoint = "https://adapter.example/mcp/url-secret"
    credential = "bearer-source-token-secret"
    source_id = credential if discovered_count == 0 else "pa"
    expected_names = [f"requested-{i:02d}" for i in range(10)]
    include = ["requested-10", endpoint, credential, "bad\nprivate-data", "requested", *reversed(expected_names)]
    payload = {
        "session_id": sid,
        "user_id": "alice",
        "configuration": {
            "version": "pa-v2",
            "memory_enabled": False,
            "mcp_sources": [
                {
                    "id": source_id,
                    "url": endpoint,
                    "bearer_token": credential,
                    "exposure": "eager",
                    "include_tools": include,
                }
            ],
        },
    }
    post = AsyncMock(side_effect=response) if isinstance(response, Exception) else AsyncMock(return_value=response)
    monkeypatch.setattr(session_mcp.httpx2.AsyncClient, "post", post)
    with pytest.raises(HTTPException) as failed:
        await config.upgrade_configuration_owned(engine, payload)
    assert failed.value.status_code == status
    events = [
        record.getMessage().removeprefix("mcp_configured_tools_missing ")
        for record in caplog.records
        if record.name == config.__name__ and record.getMessage().startswith("mcp_configured_tools_missing ")
    ]
    if status == 422:
        expected = {
            "code": "mcp_configured_tools_missing",
            "source_id": "[redacted]" if discovered_count == 0 else source_id,
            "missing_tools": ["requested", *expected_names[:9]],
            "missing_count": len(include),
        }
        assert failed.value.detail == expected
        assert [json.loads(event) for event in events] == [
            {**expected, "session_id": sid, "discovered_count": discovered_count}
        ]
    else:
        assert not events
    for secret in (credential, "url-secret", "private-data"):
        assert secret not in caplog.text
        assert secret not in str(failed.value.detail)
    assert config.read_configuration(engine, sid, "alice") == old


@pytest.mark.asyncio
async def test_invalid_role_and_user_skill_collision_leave_old_configuration(session, tmp_path):
    engine, sid = session
    old = config.read_configuration(engine, sid, "alice")
    payload = _payload(
        engine,
        sid,
        _package(tmp_path / "new", "2.0.0", "NEW_ROLE_RULE", ("audit",)),
        memory_enabled=False,
    )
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


def test_public_api_rejects_unauthorized_access_and_unknown_fields(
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
        assert client.get(f"/api/sessions/{sid}/configuration").status_code == 200


def test_public_api_preserves_mcp_validation_message(session, monkeypatch):
    _, sid = session
    app = FastAPI()
    app.include_router(config.router)
    app.dependency_overrides[deps.get_current_auth] = lambda: SimpleNamespace(
        user_id="alice", token=""
    )
    message = "MCP 来源「pa」缺少 2 个已配置工具（requested-00、requested-01），请核对工具名单后重新提交。"
    upstream = httpx.Response(
        422,
        json={"detail": message},
        request=httpx.Request("POST", "http://runner/api/internal/runner/history/configuration"),
    )
    monkeypatch.setattr(
        deps, "get_runner_internal_client",
        lambda: SimpleNamespace(
            request=AsyncMock(
                side_effect=httpx.HTTPStatusError(
                    "MCP configuration rejected", request=upstream.request, response=upstream
                )
            )
        ),
    )
    with TestClient(app) as client:
        response = client.patch(f"/api/sessions/{sid}/configuration", json={"version": "v2"})
    assert response.status_code == 422
    assert response.json() == {"detail": message}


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


@pytest.mark.asyncio
async def test_runner_cold_home_and_split_runtime_recovery(session, tmp_path, monkeypatch):
    engine, sid = session
    manager = engine.session_manager
    source = manager.sandbox_skill_root(sid)
    (source / '.sources.json').write_text('{"report":{"source":"frozen"}}')
    frozen = (source / 'report' / 'SKILL.md').read_bytes()
    home = tmp_path / 'os-home'
    home.mkdir()
    calls = []
    loop_thread = threading.get_ident()

    def resolve(info):
        calls.append(threading.get_ident())
        return home

    engine.get_session_solution(sid)
    monkeypatch.setattr(engine, '_resolve_user_home_host_path', resolve)
    await asyncio.to_thread(internal_runner._read_owned_session, engine, sid, 'alice')
    await asyncio.to_thread(engine.get_session_solution, sid)
    target = home / '.blade' / 'runtime' / sid / 'skills'
    assert manager.sandbox_skill_root(sid) == target
    assert (target / 'report' / 'SKILL.md').read_bytes() == frozen
    assert (target / '.sources.json').read_bytes() == (source / '.sources.json').read_bytes()
    assert (source / 'report' / 'SKILL.md').read_bytes() == frozen
    await asyncio.to_thread(engine.get_session_solution, sid)
    assert len(calls) == 1
    assert calls[0] != loop_thread


@pytest.mark.parametrize('state', ['complete', 'conflict', 'publish-failure'])
def test_home_recovery_preserves_existing_content(session, tmp_path, monkeypatch, state):
    from blade_agent.host.solutions.home_recovery import HomeSkillRecoveryError, recover_home_skills
    from blade_agent.host.session_skill_mutation import SessionSkillMutationCoordinator

    engine, sid = session
    solution = engine.get_session_solution(sid)
    source = engine.session_manager.sandbox_skill_root(sid)
    target = tmp_path / 'authoritative' / 'skills'
    target.mkdir(parents=True)
    if state == 'complete':
        shutil.copytree(source, target, dirs_exist_ok=True)
        (target / 'report' / 'SKILL.md').write_text('authoritative content')
    elif state == 'conflict':
        (target / 'user.txt').write_text('keep')
    else:
        rename = Path.rename
        def fail_publish(path, destination):
            if path.name == 'skills' and path.parent.name.startswith('.home-skills-'):
                raise OSError('injected publication failure')
            return rename(path, destination)
        monkeypatch.setattr(Path, 'rename', fail_publish)
    def recover():
        with SessionSkillMutationCoordinator().lock(target):
            recover_home_skills(source=source, target=target, solution=solution, role='main')
    if state == 'complete':
        recover()
        assert (target / 'report' / 'SKILL.md').read_text() == 'authoritative content'
    elif state == 'conflict':
        with pytest.raises(HomeSkillRecoveryError, match='冲突'):
            recover()
        assert (target / 'user.txt').read_text() == 'keep'
    else:
        with pytest.raises(OSError, match='injected'):
            recover()
        assert target.is_dir() and not list(target.iterdir())
    assert (source / 'report' / 'SKILL.md').is_file()


def _recover_home_process(source, target, package, ready, results):
    from blade_agent.host.session_skill_mutation import SessionSkillMutationCoordinator
    from blade_agent.host.solutions import SolutionRegistry
    from blade_agent.host.solutions.home_recovery import recover_home_skills

    solution = SolutionRegistry().load_snapshot(
        'upgrade-demo', package, validate_imported_skills=False
    )
    ready.wait(10)
    with SessionSkillMutationCoordinator().lock(target):
        already_published = (target / 'report' / 'SKILL.md').is_file()
        recover_home_skills(source=source, target=target, solution=solution, role='main')
        results.put(already_published)


@pytest.mark.process
def test_home_recovery_serializes_worker_processes(session, tmp_path):
    import multiprocessing

    engine, sid = session
    source = engine.session_manager.sandbox_skill_root(sid)
    solution = engine.get_session_solution(sid)
    target = tmp_path / 'os-home' / 'skills'
    ctx = multiprocessing.get_context('spawn')
    ready, results = ctx.Event(), ctx.Queue()
    workers = [ctx.Process(target=_recover_home_process,
        args=(source, target, solution.source_dir, ready, results)) for _ in range(3)]
    try:
        for worker in workers:
            worker.start()
        ready.set()
        for worker in workers:
            worker.join(15)
            assert worker.exitcode == 0
        assert sorted(results.get(timeout=2) for _ in workers) == [False, True, True]
        assert (target / 'report' / 'SKILL.md').read_bytes() == (source / 'report' / 'SKILL.md').read_bytes()
    finally:
        for worker in workers:
            if worker.is_alive():
                worker.terminate()
            worker.join(2)
        results.close()


@pytest.mark.asyncio
async def test_runtime_paths_bind_home_off_loop_and_reuse_hot_mapping(session, tmp_path, monkeypatch):
    import time
    import blade_agent.host._engine_runtime as runtime

    engine, sid = session
    manager = engine.session_manager
    monkeypatch.setenv('BLADE_SERVICE_OS_URL', 'http://blade-os.test')
    engine.set_sandbox_subject_resolver(lambda user_id: user_id)
    runtime._user_home_fail_cache.clear()
    calls = []
    home = tmp_path / 'os-home'
    home.mkdir()
    loop_thread = threading.get_ident()
    def resolve(*args):
        calls.append(threading.get_ident())
        return home
    monkeypatch.setattr(runtime, '_resolve_user_home_uncached', resolve)
    with pytest.raises(runtime.UserHomeUnavailableError, match='尚未绑定'):
        manager.runtime_state_dir(sid)
    assert calls == []
    started = time.perf_counter()
    root = await asyncio.to_thread(manager.runtime_state_dir, sid)
    cold_ms = (time.perf_counter() - started) * 1000
    def hot_reads():
        started = time.perf_counter()
        for _ in range(100):
            assert manager.runtime_state_dir(sid) == root
        return (time.perf_counter() - started) * 10
    hot_ms = await asyncio.to_thread(hot_reads)
    def ready_reads():
        engine.get_session_solution(sid)
        started = time.perf_counter()
        for _ in range(100):
            engine.with_session_skills(sid, lambda: None)
        return (time.perf_counter() - started) * 10
    ready_ms = await asyncio.to_thread(ready_reads)
    assert root == home / '.blade' / 'runtime' / sid
    assert calls and all(thread != loop_thread for thread in calls)
    assert len(calls) == 1
    print(f'HOME fake-network cold={cold_ms:.3f}ms; hot mapping mean={hot_ms:.3f}ms; ready scope mean={ready_ms:.3f}ms; OS calls={len(calls)}')


@pytest.mark.asyncio
async def test_app_cli_cold_home_is_resolved_off_loop(session, tmp_path, monkeypatch):
    from io import BytesIO
    from fastapi import UploadFile
    from blade_agent.server.auth import AuthenticatedUser
    from blade_agent.server.routes import app_cli
    import blade_agent.host._engine_runtime as runtime

    engine, sid = session
    home = tmp_path / 'os-home'
    home.mkdir()
    monkeypatch.setenv('BLADE_SERVICE_OS_URL', 'http://blade-os.test')
    engine.set_sandbox_subject_resolver(lambda user_id: user_id)
    runtime._user_home_fail_cache.clear()
    calls = []
    def resolve(*args):
        calls.append(threading.get_ident())
        return home
    monkeypatch.setattr(runtime, '_resolve_user_home_uncached', resolve)
    monkeypatch.setattr(app_cli, 'get_engine', lambda: engine)
    monkeypatch.setattr(app_cli, '_ensure_cli_update_is_idle', AsyncMock())
    attachment = app_cli.AppCliAttachment(command='demo', runtime='python', digest='existing')
    monkeypatch.setattr(app_cli, '_matching_app_cli_state', lambda *args, **kwargs: attachment)
    loop_thread = threading.get_ident()
    result = await app_cli.install_app_cli(
        sid, command='demo', runtime='python',
        file=UploadFile(BytesIO(b'print(1)'), filename='main.py'),
        auth=AuthenticatedUser(user_id='alice', username='', avatar_url=None, token=''),
    )
    assert result == attachment
    assert calls and all(thread != loop_thread for thread in calls)
    assert engine.session_manager.runtime_state_dir(sid) == home / '.blade' / 'runtime' / sid


@pytest.mark.asyncio
@pytest.mark.parametrize('entry', ['publish', 'shared-preview'])
async def test_async_workspace_consumers_bind_cold_home_off_loop(session, tmp_path, monkeypatch, entry):
    from blade_agent.server.auth import AuthenticatedUser
    from blade_agent.server.routes import skill_data, sessions_helpers
    import blade_agent.host._engine_runtime as runtime

    engine, sid = session
    home = tmp_path / 'os-home'
    home.mkdir()
    monkeypatch.setenv('BLADE_SERVICE_OS_URL', 'http://blade-os.test')
    engine.set_sandbox_subject_resolver(lambda user_id: user_id)
    runtime._user_home_fail_cache.clear()
    calls = []
    def resolve(*args):
        calls.append(threading.get_ident())
        return home
    monkeypatch.setattr(runtime, '_resolve_user_home_uncached', resolve)
    loop_thread = threading.get_ident()
    if entry == 'publish':
        monkeypatch.setattr(skill_data, 'get_engine', lambda: engine)
        monkeypatch.setattr(skill_data, 'normalized_registry_url', lambda: 'http://registry.test')
        monkeypatch.setattr(skill_data, 'registry_enabled', lambda _: True)
        with pytest.raises(HTTPException, match='skill_data directory not found') as error:
            await skill_data.skill_publish(sid, skill_data.SkillPublishRequest(org='demo'), None,
                AuthenticatedUser(user_id='alice', username='', avatar_url=None, token=''))
        assert error.value.status_code == 400
    else:
        engine.session_manager.index.update_shared(sid, True)
        monkeypatch.setattr(sessions_helpers, 'get_engine', lambda: engine)
        context = await sessions_helpers._require_session_sandbox_async(sid, 'viewer')
        assert context.sandbox.is_relative_to(home)
        assert context.user_home == context.sandbox / '.root'
    assert calls and all(thread != loop_thread for thread in calls)


@pytest.mark.asyncio
@pytest.mark.parametrize('app_dir', [None, '/root/apps/demo'], ids=['workspace', 'absolute'])
async def test_deploy_service_binds_cold_home_before_source_resolution(session, tmp_path, monkeypatch, app_dir):
    from blade_agent.services.app_publish import PublishService, DeployComposeParams
    import blade_agent.host._engine_runtime as runtime

    engine, sid = session
    home = tmp_path / 'os-home'
    absolute_app = home / 'apps' / 'demo'
    absolute_app.mkdir(parents=True)
    monkeypatch.setenv('BLADE_SERVICE_OS_URL', 'http://blade-os.test')
    engine.set_sandbox_subject_resolver(lambda user_id: user_id)
    runtime._user_home_fail_cache.clear()
    calls = []
    def resolve(*args):
        calls.append(threading.get_ident())
        return home
    monkeypatch.setattr(runtime, '_resolve_user_home_uncached', resolve)
    service = PublishService(engine=engine,
        blade_os_client=SimpleNamespace(is_configured=lambda: True))
    monkeypatch.setattr(service, '_require_project', lambda _: SimpleNamespace(id=1, name='demo'))
    monkeypatch.setattr(service, '_lookup_blade_os_by_project', AsyncMock(side_effect=RuntimeError('stop before upload')))
    sources = []
    original = service._resolve_deploy_source_dir
    def source(*args, **kwargs):
        result = original(*args, **kwargs)
        sources.append(result)
        return result
    monkeypatch.setattr(service, '_resolve_deploy_source_dir', source)
    loop_thread = threading.get_ident()
    with pytest.raises(RuntimeError, match='stop before upload'):
        await service.deploy_to_blade_os(session_id=sid, user_id='alice', app_dir=app_dir,
            compose_params=DeployComposeParams(container_port=3000, host_port=18000))
    expected = absolute_app if app_dir else engine.session_manager.sandbox_workspace_for_session(sid)
    assert sources == [expected]
    assert calls and all(thread != loop_thread for thread in calls)


@pytest.mark.asyncio
async def test_upload_recovers_split_skills_before_creating_authoritative_content(session, tmp_path, monkeypatch):
    from blade_agent.server.routes import skills
    from blade_agent.host.skills import SessionSkillUploadRequest

    engine, sid = session
    manager = engine.session_manager
    source = manager.sandbox_skill_root(sid)
    frozen = (source / 'report' / 'SKILL.md').read_bytes()
    (source / '.sources.json').write_text('{"solution_managed_skills":["report"]}')
    home = tmp_path / 'os-home'
    home.mkdir()
    monkeypatch.setenv('BLADE_SERVICE_OS_URL', 'http://blade-os.test')
    monkeypatch.setattr(engine, '_resolve_user_home_host_path', lambda _: home)
    monkeypatch.setattr(skills, '_service_or_503', lambda _: SimpleNamespace(sync_session_skills=AsyncMock()))
    monkeypatch.setattr(engine.chat, 'emit_partner_skill_installed', AsyncMock())
    result = await skills._upload_session_skill(sid, SessionSkillUploadRequest(
        name='user/extra', files=[{'path': 'SKILL.md', 'content': '---\nname: extra\ndescription: extra\n---\nextra'}]),
        'alice', engine)
    assert result.name == 'user/extra'
    target = manager.sandbox_skill_root(sid)
    assert target == home / ".blade" / "runtime" / sid / "skills"
    assert (target / 'report' / 'SKILL.md').read_bytes() == frozen
    assert (target / 'user' / 'extra' / 'SKILL.md').is_file()
    assert (target / '.sources.json').read_bytes() == (source / '.sources.json').read_bytes()
    assert (source / 'report' / 'SKILL.md').read_bytes() == frozen
    engine._session_local_solutions.clear()
    assert await asyncio.to_thread(engine.get_session_solution, sid) is not None


@pytest.mark.asyncio
@pytest.mark.parametrize('location', ['os', 'fallback'])
async def test_skill_use_resolves_injected_cold_home_paths_off_loop(session, tmp_path, monkeypatch, location):
    import blade_agent.host._engine_runtime as runtime

    engine, sid = session
    manager = engine.session_manager
    home = tmp_path / 'os-home'
    home.mkdir()
    if location == 'os':
        target = home / '.blade' / 'runtime' / sid
        target.parent.mkdir(parents=True)
        shutil.move(str(manager.runtime_state_dir(sid)), target)
    monkeypatch.setenv('BLADE_SERVICE_OS_URL', 'http://blade-os.test')
    engine.set_sandbox_subject_resolver(lambda user_id: user_id)
    runtime._user_home_fail_cache.clear()
    calls = []
    def resolve(*args):
        calls.append(threading.get_ident())
        return home
    monkeypatch.setattr(runtime, '_resolve_user_home_uncached', resolve)
    payload = AsyncMock(return_value={'ok': True})
    monkeypatch.setattr(engine.skill_use_service, '_use_payload', payload)
    loop_thread = threading.get_ident()
    result = await engine.skill_use_service.use_skill(sid, 'report', _registry_token=None)
    assert result == {'ok': True}
    assert 'OLD_ROLE_RULE' in payload.await_args.kwargs['content']
    assert Path(payload.await_args.kwargs['meta'].md_path).is_relative_to(home)
    assert calls and all(thread != loop_thread for thread in calls)


@pytest.mark.asyncio
@pytest.mark.parametrize('binding', ['none', 'builtin', 'snapshot-empty'])
@pytest.mark.parametrize('first_access', ['prepare', 'upload'])
async def test_home_tree_recovery_preserves_user_skills_without_frozen_solution(session, tmp_path, monkeypatch, binding, first_access):
    from blade_agent.host.skills import SessionSkillUploadRequest
    from blade_agent.server.routes import skills

    engine, _ = session
    manager = engine.session_manager
    if binding == 'none':
        sid = 'plain-session'
        manager.create_session(sid, 'plain', user_id='alice')
        manager.index.update_solution_binding(sid, biz_role_id=None)
    elif binding == 'builtin':
        sid = engine.create_session('builtin', user_id='alice', defer_solution_init=True)
    else:
        package = engine.solution_registry.load_from_dir(_package(tmp_path / 'empty', '1.0.0', 'EMPTY_ROLE', skills=()))
        sid = engine.create_session('empty role', user_id='alice', session_solution=package, defer_solution_init=True)
    source = manager.sandbox_skill_root(sid)
    saved = source / 'user' / 'saved' / 'SKILL.md'
    saved.parent.mkdir(parents=True)
    saved.write_text('---\nname: saved\ndescription: saved\n---\nKEEP')
    home = tmp_path / 'os-home'
    home.mkdir()
    monkeypatch.setenv('BLADE_SERVICE_OS_URL', 'http://blade-os.test')
    monkeypatch.setattr(engine, '_resolve_user_home_host_path', lambda _: home)
    if first_access == 'prepare':
        await asyncio.to_thread(engine.get_session_solution, sid)
    else:
        monkeypatch.setattr(skills, '_service_or_503', lambda _: SimpleNamespace(sync_session_skills=AsyncMock()))
        monkeypatch.setattr(engine.chat, 'emit_partner_skill_installed', AsyncMock())
        await skills._upload_session_skill(sid, SessionSkillUploadRequest(name='user/new',
            files=[{'path': 'SKILL.md', 'content': '---\nname: new\ndescription: new\n---\nNEW'}]), 'alice', engine)
    target = home / '.blade' / 'runtime' / sid / 'skills'
    assert (target / 'user' / 'saved' / 'SKILL.md').read_bytes() == saved.read_bytes()
    if first_access == 'upload':
        assert (target / 'user' / 'new' / 'SKILL.md').is_file()
    engine._session_local_solutions.clear()
    solution = await asyncio.to_thread(engine.get_session_solution, sid)
    assert (solution is None) == (binding == 'none')


@pytest.mark.asyncio
@pytest.mark.parametrize('entry', ['stats', 'list', 'refresh'])
async def test_skill_read_scans_recover_before_prepare(session, tmp_path, monkeypatch, entry):
    from blade_agent.server.routes import sessions

    engine, sid = session
    home = tmp_path / 'os-home'
    home.mkdir()
    monkeypatch.setenv('BLADE_SERVICE_OS_URL', 'http://blade-os.test')
    monkeypatch.setattr(engine, '_resolve_user_home_host_path', lambda _: home)
    if entry == 'stats':
        from concurrent.futures import ThreadPoolExecutor
        def remote_count(_token):
            with ThreadPoolExecutor(max_workers=1) as pool:
                assert pool.submit(engine.run_session_skill_mutation, sid, lambda: True,
                    timeout=0).result(timeout=2)
            return True, 1
        monkeypatch.setattr(engine.skill_registry, 'count_installed_skills', remote_count)
        result = await engine.get_skill_stats(sid)
        assert 'report' in result['loaded_skill_names']
    elif entry == 'list':
        result = await engine.list_session_skills(sid)
        assert 'report' in [item['skill_id'] for item in result]
    else:
        monkeypatch.setattr(sessions, 'get_engine', lambda: engine)
        result = await sessions.refresh_session(sid, 'alice')
        assert result['skills']['preserved'] == 1
    assert (home / '.blade' / 'runtime' / sid / 'skills' / 'report' / 'SKILL.md').is_file()


@pytest.mark.parametrize('kind', ['dangling', 'empty', 'complete'])
def test_home_recovery_rejects_target_root_symlinks(session, tmp_path, kind):
    from blade_agent.host.solutions.home_recovery import HomeSkillRecoveryError, recover_home_skills

    engine, sid = session
    source = engine.session_manager.sandbox_skill_root(sid)
    solution = engine.get_session_solution(sid)
    outside = tmp_path / 'outside'
    if kind == 'empty':
        outside.mkdir()
    elif kind == 'complete':
        shutil.copytree(source, outside)
    target = tmp_path / 'linked-skills'
    target.symlink_to(outside, target_is_directory=True)
    with pytest.raises(HomeSkillRecoveryError, match='符号链接'):
        recover_home_skills(source=source, target=target, solution=solution, role='main')
    assert target.is_symlink()
    assert (source / 'report' / 'SKILL.md').is_file()


@pytest.mark.asyncio
async def test_warm_solution_cache_does_not_accept_replaced_root_symlink(session, tmp_path):
    from blade_agent.host.solutions import CorruptedSessionError

    engine, sid = session
    await asyncio.to_thread(engine.get_session_solution, sid)
    root = engine.session_manager.sandbox_skill_root(sid)
    outside = tmp_path / 'outside'
    root.rename(outside)
    root.symlink_to(outside, target_is_directory=True)
    with pytest.raises(CorruptedSessionError, match='符号链接'):
        await asyncio.to_thread(engine.get_session_solution, sid)


@pytest.mark.asyncio
async def test_mcp_discovery_recovers_before_scanning_a_cached_empty_tree(session, tmp_path, monkeypatch):
    engine, sid = session
    manager = engine.session_manager
    home = tmp_path / 'os-home'
    home.mkdir()
    monkeypatch.setenv('BLADE_SERVICE_OS_URL', 'http://blade-os.test')
    monkeypatch.setattr(engine, '_resolve_user_home_host_path', lambda _: home)
    await engine.ensure_user_home_async('alice')
    root = manager.sandbox_skill_root(sid)
    root.mkdir(parents=True)
    assert engine.skill_registry.get_session_skills(root) == []
    engine._session_local_solutions.clear()
    summaries = AsyncMock(return_value=[{'name': 'ping', 'description': 'Ping', 'signature': {}}])
    monkeypatch.setattr(engine.skill_use_service, '_tool_summaries', summaries)
    result = await engine.skill_use_service.list_mcp_tools(sid, 'report')
    assert result['skill_id'] == 'report'
    assert result['tools'][0]['name'] == 'ping'
    assert Path(summaries.await_args.args[1].md_path).is_relative_to(home)
    assert (root / 'report' / 'SKILL.md').is_file()


@pytest.mark.asyncio
@pytest.mark.parametrize('entry', ['configuration', 'replacement'])
@pytest.mark.parametrize('binding', ['snapshot', 'builtin', 'none'])
async def test_preserving_replacement_keeps_fallback_user_skills(session, tmp_path, monkeypatch, entry, binding):
    engine, original_sid = session
    manager = engine.session_manager
    if binding == 'snapshot':
        sid = original_sid
    elif binding == 'builtin':
        sid = engine.create_session('builtin', user_id='alice', defer_solution_init=True)
    else:
        sid = 'plain-replacement'
        manager.create_session(sid, 'plain', user_id='alice')
        manager.index.update_solution_binding(sid, biz_role_id=None)
    source = manager.sandbox_skill_root(sid)
    saved = source / 'user' / 'saved' / 'SKILL.md'
    saved.parent.mkdir(parents=True)
    saved.write_text('---\nname: saved\ndescription: saved\n---\nKEEP')
    home = tmp_path / 'os-home'
    home.mkdir()
    monkeypatch.setenv('BLADE_SERVICE_OS_URL', 'http://blade-os.test')
    monkeypatch.setattr(engine, '_resolve_user_home_host_path', lambda _: home)
    package = _package(tmp_path / 'replacement', '2.0.0', 'NEW_ROLE')
    if entry == 'configuration':
        await config.upgrade_configuration_owned(engine, _payload(engine, sid, package, biz_role_id='main'))
    else:
        solution = engine.solution_registry.load_from_dir(package)
        await asyncio.to_thread(engine.replace_session_solution_snapshot, sid, solution,
            solution_identity=SessionSolutionIdentity.from_snapshot(solution.id),
            biz_role_id='main', preserve_user_skills=True)
    target = home / '.blade' / 'runtime' / sid / 'skills'
    assert (target / 'user' / 'saved' / 'SKILL.md').read_bytes() == saved.read_bytes()
    assert 'NEW_ROLE' in (target / 'report' / 'SKILL.md').read_text()
    assert (await asyncio.to_thread(engine.get_session_solution, sid)).version == '2.0.0'


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["success", "failure", "cancel"])
async def test_inline_solution_scope_survives_commit_and_cleans_up(
    session, tmp_path, monkeypatch, outcome
):
    engine, sid = session
    package = _package(tmp_path / "inline", "2.0.0", "INLINE_RULE")
    files = [
        {"path": p.relative_to(package).as_posix(), "content": p.read_text()}
        for p in package.rglob("*") if p.is_file()
    ]
    started, release = threading.Event(), threading.Event()
    roots = []
    commit = config._commit
    loop_thread = threading.get_ident()

    def wrapped(*args):
        assert threading.get_ident() != loop_thread
        solution = args[9]
        roots.append(solution.source_dir)
        assert solution.source_dir.is_dir()
        started.set()
        assert release.wait(5)
        assert solution.source_dir.is_dir(), "Cancellation must not remove files under the writer"
        if outcome == "failure":
            raise ValueError("install failed")
        return commit(*args)

    monkeypatch.setattr(config, "_commit", wrapped)
    payload = {"session_id": sid, "user_id": "alice", "configuration": {
        "version": "inline-v2", "session_solution_files": files,
    }}
    before = engine.session_asset_store.count_user_assets("alice")
    work = asyncio.create_task(config.upgrade_configuration_owned(engine, payload))
    try:
        assert await asyncio.to_thread(started.wait, 5)
        if outcome == "cancel":
            work.cancel()
        release.set()
        if outcome == "success":
            await work
            assert engine.get_session_solution(sid).version == "2.0.0"
            await config.upgrade_configuration_owned(engine, payload)
            assert len(roots) == 1, "Same-version retry must not stage another package"
        elif outcome == "failure":
            with pytest.raises(HTTPException, match="install failed"):
                await work
        else:
            with pytest.raises(asyncio.CancelledError):
                await work
        assert roots and all(not p.exists() for p in roots)
        assert engine.session_asset_store.count_user_assets("alice") == before
    finally:
        release.set()
        if not work.done():
            await work


@pytest.mark.asyncio
async def test_inline_create_resolution_cleans_up_after_invalid_role(session, tmp_path):
    from contextlib import ExitStack
    from blade_agent.server.auth import AuthenticatedUser
    from blade_agent.server.routes import sessions

    engine, _ = session
    package = _package(tmp_path / "inline-create", "2.0.0", "CREATE_RULE")
    files = [{"path": p.relative_to(package).as_posix(), "content": p.read_text()}
             for p in package.rglob("*") if p.is_file()]
    scope = ExitStack()
    try:
        resolved = await sessions._resolve_session_solution_input(
            engine, sessions.CreateSessionRequest(session_solution_files=files, biz_role_id="main"),
            "alice", auth=AuthenticatedUser(user_id="alice", username="", avatar_url=None, token=""),
            solution_scope=scope,
        )
        root = resolved.session_input.solution.source_dir
        assert root.is_dir()
        with pytest.raises(HTTPException):
            await sessions._resolve_session_solution_input(
                engine, sessions.CreateSessionRequest(session_solution_files=files, biz_role_id="missing"),
                "alice", auth=AuthenticatedUser(user_id="alice", username="", avatar_url=None, token=""),
                solution_scope=scope,
            )
    finally:
        await asyncio.to_thread(scope.close)
    assert not root.exists()


@pytest.mark.asyncio
async def test_cancel_inline_preparation_waits_for_thread_then_removes_files(
    session, tmp_path, monkeypatch
):
    from contextlib import contextmanager

    engine, sid = session
    package = _package(tmp_path / "cancel-prepare", "2.0.0", "UNUSED_RULE")
    files = [{"path": p.relative_to(package).as_posix(), "content": p.read_text()}
             for p in package.rglob("*") if p.is_file()]
    prepare = engine.session_asset_store.prepare_solution_files
    started, release = threading.Event(), threading.Event()
    roots = []

    @contextmanager
    def paused(*args):
        with prepare(*args) as solution:
            roots.append(solution.source_dir)
            started.set()
            assert release.wait(5)
            yield solution

    monkeypatch.setattr(engine.session_asset_store, "prepare_solution_files", paused)
    work = asyncio.create_task(config.upgrade_configuration_owned(engine, {
        "session_id": sid, "user_id": "alice", "configuration": {
            "version": "cancelled", "session_solution_files": files,
        },
    }))
    try:
        assert await asyncio.to_thread(started.wait, 5)
        work.cancel()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await work
        assert roots and all(not root.exists() for root in roots)
        assert engine.get_session_solution(sid).version == "1.0.0"
    finally:
        release.set()
        if not work.done():
            await work
