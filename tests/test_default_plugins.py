"""Default activation reads the local mirror and never queries Hub."""
from __future__ import annotations

import asyncio
import json
import threading
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
import sqlalchemy as sa
from sqlalchemy.orm import sessionmaker

from blade_agent.host.resources import default_plugins
from blade_agent.host.resources.plugin_display import read_plugin_display


@pytest.fixture
def mirror(tmp_path, monkeypatch):
    engine = sa.create_engine(f"sqlite:///{tmp_path / 'mirror.db'}")
    with engine.begin() as conn:
        conn.execute(sa.text("CREATE TABLE users(id TEXT PRIMARY KEY, org_id TEXT)"))
        conn.execute(sa.text("INSERT INTO users VALUES('alice','org'),('bob','org')"))
        conn.execute(sa.text("CREATE TABLE plugin_installation(org_id TEXT, owner_id TEXT, plugin_id TEXT, digest TEXT, package_root TEXT, PRIMARY KEY(org_id,owner_id,plugin_id))"))
    monkeypatch.setattr(default_plugins.db, "get_sessionmaker", lambda _: sessionmaker(engine))

    def add(name, enabled=True, owner="alice", org="org", cached=True):
        root = tmp_path / f"{owner}-{org}-{name}"
        root.mkdir()
        (root / "plugin.json").write_text(json.dumps({"extensions": {"cn.com.bladeai.agent": {"default_enabled": enabled}}}))
        with engine.begin() as conn:
            conn.execute(sa.text("INSERT INTO plugin_installation VALUES(:org,:owner,:name,'digest',:root)"), {"org": org, "owner": owner, "name": name, "root": str(root) if cached else None})
        return root

    yield add
    engine.dispose()


@pytest.mark.parametrize("value,expected", [(True, True), (False, False), (1, False), ("true", False), (None, False)])
def test_default_enabled_requires_boolean(value, expected):
    raw = json.dumps({"extensions": {"cn.com.bladeai.agent": {"default_enabled": value}}}).encode()
    assert read_plugin_display(raw).default_enabled is expected
    assert read_plugin_display(b"{}").default_enabled is False


def test_local_mirror_filters_owner_org_missing_cache_and_opt_in(mirror):
    root = mirror("proof")
    mirror("off", False)
    mirror("bob", owner="bob")
    mirror("old-org", org="old")
    mirror("not-cached", cached=False)
    result, needs_catalog = default_plugins.read_default_plugins(Path("unused"), "alice")
    assert needs_catalog
    assert [(item.name, package) for item, package in result] == [("proof", root)]


@pytest.mark.asyncio
async def test_defaults_use_normal_activation_and_read_off_loop(mirror, monkeypatch):
    root = mirror("proof")
    mirror("off", False)
    read = default_plugins.read_manifest_bytes
    loop_thread = threading.get_ident()

    def check_thread(*args):
        assert threading.get_ident() != loop_thread
        return read(*args)

    monkeypatch.setattr(default_plugins, "read_manifest_bytes", check_thread)
    resources = SimpleNamespace(plugin_catalog=None, set_plugin_active=AsyncMock(), _record_plugin_error=AsyncMock())
    token = AsyncMock(return_value="token")
    await default_plugins.enable_default_plugins(resources, Path("unused"), "new", "alice", registry_token_for=token)
    call = resources.set_plugin_active.call_args
    assert call.args == ("new", "proof", True)
    assert call.kwargs["installed_plugin"].digest == "digest"
    assert call.kwargs["cached_package"] == root
    # No token or Hub access needed just to discover default declarations.
    token.assert_not_called()


@pytest.mark.asyncio
async def test_parallel_defaults_failure_and_timeout_do_not_fail_creation(mirror, monkeypatch):
    for name in ("ok", "failed", "timeout"):
        mirror(name)
    entered = set()
    all_entered = asyncio.Event()

    async def activate(_sid, name, *_args, **_kwargs):
        entered.add(name)
        if len(entered) == 3:
            all_entered.set()
        await all_entered.wait()
        if name == "failed":
            raise ValueError("bad plugin")
        if name == "timeout":
            await asyncio.Event().wait()

    resources = SimpleNamespace(plugin_catalog=None, set_plugin_active=activate, _record_plugin_error=AsyncMock())
    monkeypatch.setattr(default_plugins, "DEFAULT_PLUGIN_TIMEOUT", 0.1)
    await default_plugins.enable_default_plugins(resources, Path("unused"), "new", "alice", registry_token_for=AsyncMock())
    await asyncio.gather(*default_plugins._pending_defaults, return_exceptions=True)
    assert entered == {"ok", "failed", "timeout"}
    errors = {call.args[1]: call.args[2] for call in resources._record_plugin_error.call_args_list}
    assert set(errors) == {"failed", "timeout"}
    assert "超时" in errors["timeout"]


@pytest.mark.asyncio
async def test_mirror_failure_is_best_effort(monkeypatch):
    def unavailable(*_args):
        raise OSError("db unavailable")
    monkeypatch.setattr(default_plugins, "read_default_plugins", unavailable)
    resources = SimpleNamespace(plugin_catalog=None, set_plugin_active=AsyncMock())
    await default_plugins.enable_default_plugins(resources, Path("unused"), "new", "alice", registry_token_for=AsyncMock())
    resources.set_plugin_active.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["valid", "failed", "timeout"])
async def test_real_activation_projects_skills_and_persists_failures(tmp_path, monkeypatch, outcome):
    from tests.test_plugin_display import Hub, package_bytes, runtime_for
    from blade_agent.host.sessions.index import SessionIndex
    from blade_agent.host.resources.store import ResourceStore

    index = SessionIndex(tmp_path)
    index.create("new", "new", user_id="alice")
    index.create("existing", "existing", user_id="alice")
    index.create("seed", "seed", user_id="alice")
    payload = package_bytes(metadata={"default_enabled": True}, **{"skills/proof/SKILL.md": "# Proof\nReview a document."})

    preparing = asyncio.Event()

    async def prepare(*_args):
        preparing.set()
        if outcome == "failed":
            raise OSError("plugin unavailable")
        if outcome == "timeout":
            await asyncio.Event().wait()

    runtime = runtime_for(tmp_path, index, Hub(payload), prepare_mcp=prepare)
    runtime._resource_meta_dir = lambda sid: tmp_path / ".resource-meta" / sid
    # Production path resolvers read session ownership before resolving HOME.
    def runtime_state_dir(sid):
        assert index.get(sid) is not None
        return tmp_path / "runtime" / sid
    runtime._runtime_state_dir = runtime_state_dir
    runtime._resource_cache_dir = lambda sid: tmp_path / "cache" / index.get(sid).user_id
    publisher = SimpleNamespace(package=AsyncMock(side_effect=ValueError("包不属于当前会话")), schedule_catalog=Mock())
    runtime._go_plugins = publisher
    package = runtime.store_for("seed").cache_put("plugins", "demo", "digest", payload)
    assert package == tmp_path / ".resource-meta/seed/registry-cache/plugins/demo/digest"
    from blade_agent.host.resources.hub import InstalledItem
    monkeypatch.setattr(default_plugins, "read_default_plugins", lambda *_: ([(InstalledItem("plugins", "demo", "digest", {}), package)], False))
    def no_hub(*_args):
        pytest.fail("new-session activation must not call Hub")
    runtime.sync._client_factory = no_hub
    loop_thread = threading.get_ident()
    original_get = ResourceStore.get
    def off_loop_get(*args):
        assert threading.get_ident() != loop_thread
        return original_get(*args)
    monkeypatch.setattr(ResourceStore, "get", off_loop_get)
    if outcome == "timeout":
        wait = asyncio.wait

        async def expire_during_prepare(tasks, *, timeout):
            await asyncio.wait_for(preparing.wait(), timeout=timeout)
            return await wait(tasks, timeout=0)

        monkeypatch.setattr(default_plugins.asyncio, "wait", expire_during_prepare)
    sql_engine = index._sessionmaker.kw["bind"]
    def off_loop_sql(*_args):
        assert threading.get_ident() != loop_thread
    sa.event.listen(sql_engine, "before_cursor_execute", off_loop_sql)
    try:
        await default_plugins.enable_default_plugins(runtime, tmp_path / ".sessions.db", "new", "alice", registry_token_for=AsyncMock())
        await asyncio.gather(*default_plugins._pending_defaults, return_exceptions=True)
    finally:
        sa.event.remove(sql_engine, "before_cursor_execute", off_loop_sql)
    assert index.get_plugin_selection("new") == {"demo"}
    assert index.get_plugin_selection("existing") == set()
    store = runtime.store_for("new")
    statuses = {status.name: status for status in store.plugin_statuses()}
    assert statuses["demo"].status == ("valid" if outcome == "valid" else "error")
    publisher.package.assert_not_awaited()
    publisher.schedule_catalog.assert_called_once_with("new", "demo")
    if outcome == "timeout":
        assert "超时" in statuses["demo"].reason
    assert (store.skill_root() / "demo" / "proof" / "SKILL.md").is_file()


@pytest.mark.asyncio
@pytest.mark.parametrize("previous_digest", [None, "old"], ids=["no-package", "different-digest"])
async def test_normal_activation_publishes_current_digest_from_own_cache(tmp_path, previous_digest):
    from tests.test_plugin_display import Hub, package_bytes, runtime_for
    from blade_agent.host.sessions.index import SessionIndex

    index = SessionIndex(tmp_path)
    index.create("new", "new", user_id="alice")
    payload = package_bytes()
    hub = Hub(payload)
    hub.download = AsyncMock(wraps=hub.download)
    runtime = runtime_for(tmp_path, index, hub)
    runtime._resource_meta_dir = lambda sid: tmp_path / ".resource-meta" / sid
    publisher = SimpleNamespace(installed=AsyncMock(), package=AsyncMock(), schedule_catalog=Mock())
    runtime._go_plugins = publisher
    if previous_digest is not None:
        runtime.store_for("seed").cache_put("plugins", "demo", previous_digest, payload)

    result = await runtime.set_plugin_active("new", "demo", True)

    assert result["status"] == "valid"
    hub.download.assert_awaited_once_with("plugins", "demo")
    publisher.package.assert_awaited_once_with(
        "new", "demo", "d1", tmp_path / ".resource-meta/new/registry-cache/plugins/demo/d1",
    )
    publisher.schedule_catalog.assert_called_once_with("new", "demo")


@pytest.mark.asyncio
async def test_prepare_plugin_session_resolves_owner_off_loop():
    from blade_agent.host.engine import Engine

    loop_thread = threading.get_ident()
    def resolve(sid):
        assert sid == "new"
        assert threading.get_ident() != loop_thread
        return "alice"
    engine = SimpleNamespace(
        _resolve_session_user_id=resolve, ensure_user_home_async=AsyncMock(),
    )
    await Engine._prepare_plugin_session(engine, "new")
    engine.ensure_user_home_async.assert_awaited_once_with("alice")


@pytest.mark.asyncio
async def test_timeout_does_not_wait_for_cancellation_cleanup(mirror, monkeypatch):
    mirror("slow")
    cleanup_started = asyncio.Event()
    release_cleanup = asyncio.Event()

    async def activate(*_args, **_kwargs):
        try:
            await asyncio.Event().wait()
        finally:
            # Real selection writes drain on cancellation; file error persistence
            # can also wait for a busy session mutation lock.
            cleanup_started.set()
            await release_cleanup.wait()

    resources = SimpleNamespace(plugin_catalog=None, set_plugin_active=activate, _record_plugin_error=AsyncMock())
    monkeypatch.setattr(default_plugins, "DEFAULT_PLUGIN_TIMEOUT", 0.02)
    try:
        await asyncio.wait_for(default_plugins.enable_default_plugins(
            resources, Path("unused"), "new", "alice", registry_token_for=AsyncMock(),
        ), timeout=1)
        await asyncio.wait_for(cleanup_started.wait(), timeout=1)
        assert not release_cleanup.is_set()
    finally:
        release_cleanup.set()
        await asyncio.gather(*default_plugins._pending_defaults, return_exceptions=True)
    resources._record_plugin_error.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("has_installation", [False, True], ids=["empty-mirror", "missing-package"])
async def test_sdk_cold_creation_discovers_defaults_without_home_catalog(mirror, monkeypatch, has_installation):
    if has_installation:
        mirror("uncached", cached=False)
    def publish(*_args, **_kwargs):
        mirror("proof")
        return []
    catalog = SimpleNamespace(list_for_user=AsyncMock(side_effect=publish))
    resources = SimpleNamespace(plugin_catalog=catalog, set_plugin_active=AsyncMock(), _record_plugin_error=AsyncMock())
    token = AsyncMock(return_value="registry-token")
    await default_plugins.enable_default_plugins(resources, Path("unused"), "sdk-new", "alice", registry_token_for=token)
    catalog.list_for_user.assert_awaited_once_with("alice", token="registry-token")
    assert resources.set_plugin_active.call_args.args == ("sdk-new", "proof", True)


@pytest.mark.asyncio
async def test_complete_mirror_reuses_cache_without_refreshing_catalog(mirror):
    mirror("proof")
    resources = SimpleNamespace(plugin_catalog=SimpleNamespace(list_for_user=AsyncMock()), set_plugin_active=AsyncMock())
    await default_plugins.enable_default_plugins(resources, Path("unused"), "new", "alice", registry_token_for=AsyncMock())
    resources.plugin_catalog.list_for_user.assert_not_awaited()
    resources.set_plugin_active.assert_awaited_once()


@pytest.mark.asyncio
async def test_cold_discovery_failure_keeps_known_cached_defaults(mirror):
    mirror("proof")
    mirror("uncached", cached=False)
    resources = SimpleNamespace(
        plugin_catalog=SimpleNamespace(list_for_user=AsyncMock(side_effect=OSError("offline"))),
        set_plugin_active=AsyncMock(),
    )
    await default_plugins.enable_default_plugins(resources, Path("unused"), "new", "alice", registry_token_for=AsyncMock())
    assert resources.set_plugin_active.call_args.args == ("new", "proof", True)


@pytest.mark.asyncio
async def test_slow_cold_discovery_does_not_delay_cached_activation(mirror, monkeypatch):
    mirror("proof")
    mirror("uncached", cached=False)
    warm_started = asyncio.Event()
    async def discover(*_args, **_kwargs):
        await warm_started.wait()
        await asyncio.Event().wait()
    async def activate(*_args, **_kwargs):
        warm_started.set()
    resources = SimpleNamespace(
        plugin_catalog=SimpleNamespace(list_for_user=discover),
        set_plugin_active=AsyncMock(side_effect=activate), _record_plugin_error=AsyncMock(),
    )
    monkeypatch.setattr(default_plugins, "DEFAULT_PLUGIN_TIMEOUT", 0.1)
    await default_plugins.enable_default_plugins(resources, Path("unused"), "new", "alice", registry_token_for=AsyncMock())
    await asyncio.gather(*default_plugins._pending_defaults, return_exceptions=True)
    assert warm_started.is_set()
    resources.set_plugin_active.assert_awaited_once()


def test_store_default_cannot_override_bundled_proofreader(mirror):
    name = "official-doc-proofread"
    mirror(name, enabled=True)
    assert default_plugins.read_default_plugins(Path("unused"), "alice") == ([], False)
    selected, _ = default_plugins.read_default_plugins(Path("unused"), "alice", frozenset({name}))
    assert [(item.name, root.parent.name) for item, root in selected] == [(name, "plugins")]
