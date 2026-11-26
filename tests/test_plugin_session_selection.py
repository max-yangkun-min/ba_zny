"""Session intent survives preparation failures and independent writers."""
from __future__ import annotations

import asyncio
import io
import json
import shutil
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
import sqlalchemy as sa

from blade_agent.host.resources.hub import HubError, InstalledItem
from blade_agent.host.resources.runtime import ResourceRuntime
from blade_agent.host.sandbox import SandboxCreateError
from blade_agent.host.sessions.index import SessionIndex


def package(name="demo") -> bytes:
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w") as z:
        z.writestr("plugin.json", json.dumps({
            "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", "name": name,
        }))
        z.writestr("skills/greet/SKILL.md", "---\nname: greet\ndescription: greet\n---\nHello")
    return data.getvalue()


class Hub:
    def __init__(self):
        self.downloads = 0
        self.digest = "d1"
        self.fail = False
        self.started = asyncio.Event()
        self.release: asyncio.Event | None = None

    async def installed(self):
        return [InstalledItem("plugins", "demo", self.digest, {})]

    async def download(self, kind, name):
        self.downloads += 1
        self.started.set()
        if self.release:
            await self.release.wait()
        if self.fail:
            raise HubError("download failed")
        return package()


def runtime_for(tmp_path: Path, index: SessionIndex, hub: Hub, *, prepare_mcp=None, forget_mcp=None) -> ResourceRuntime:
    runtime = ResourceRuntime(
        runtime_state_dir=lambda sid: tmp_path / "runtime" / sid,
        runtime_state_display_path=lambda sid: tmp_path / "runtime" / sid,
        resource_meta_dir=lambda sid: tmp_path / "server-resource-meta" / sid,
        resource_cache_dir=lambda sid: tmp_path / "server-resource-cache" / getattr(index.get(sid), "user_id", sid),
        execution_runtime=None,
        token_for=lambda sid: asyncio.sleep(0, result="user-bh-token"),
        env_for=lambda sid: {},
        plugin_selection=index.get_plugin_selection,
        select_plugin=index.set_plugin_selected,
        plugin_mutation=index.run_plugin_mutation,
        prepare_mcp=prepare_mcp,
        forget_mcp=forget_mcp,
    )
    runtime.sync._client_factory = lambda token: hub
    return runtime


@pytest.fixture
def index(tmp_path):
    result = SessionIndex(tmp_path / "db")
    result.create("s1", "test", user_id="ba-user")
    result.create("s2", "test", user_id="ba-user")
    return result


def test_selection_survives_other_writers_extra_replacement_and_restart(tmp_path, index):
    other = SessionIndex(tmp_path / "db")
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = [pool.submit(writer.set_plugin_selected, "s1", name, True)
                   for writer, name in [(index, "a"), (other, "b")]]
        for result in results:
            result.result()
    index.upsert_extra_info("s1", {"customer": "value"})
    index.upsert_extra_info("s1", {})
    restored = SessionIndex(tmp_path / "db")
    assert restored.get_plugin_selection("s1") == {"a", "b"}
    assert restored.get_plugin_selection("s2") == set()
    with pytest.raises(ValueError):
        restored.set_plugin_selected("missing", "a", True)


def test_plugin_metadata_uses_the_server_owned_root(tmp_path, index):
    runtime = runtime_for(tmp_path, index, Hub())
    store = runtime.store_for("s1")

    assert store.meta_root == tmp_path / "server-resource-meta" / "s1"
    assert store.cache_root == tmp_path / "server-resource-cache" / "ba-user"
    assert store.plugin_cache_root == tmp_path / "server-resource-meta" / "s1" / "registry-cache"
    assert not store.meta_root.is_relative_to(store.root.parent)
    assert not store.cache_root.is_relative_to(store.root.parent)
    assert not store.plugin_cache_root.is_relative_to(store.root.parent)


def test_only_plugin_cache_is_session_scoped(tmp_path, index):
    runtime = runtime_for(tmp_path, index, Hub())
    first = runtime.store_for("s1")
    second = runtime.store_for("s2")

    assert first._cache_dir("plugins", "demo", "d1") != second._cache_dir("plugins", "demo", "d1")
    assert first._cache_dir("hooks", "hook", "d1") == second._cache_dir("hooks", "hook", "d1")


@pytest.mark.asyncio
async def test_mcp_preparation_runs_after_sandbox_package_is_ready(tmp_path, index):
    async def prepare_mcp(session_id, name, package):
        assert index.get_plugin_selection(session_id) == {"demo"}
        assert package == runtime.store_for(session_id).dir("plugins", name)

    runtime = runtime_for(tmp_path, index, Hub(), prepare_mcp=prepare_mcp)
    result = await runtime.set_plugin_active("s1", "demo", True)

    assert result["active"] and result["status"] == "valid"


def test_session_deletion_forgets_mcp_preparation_locks(tmp_path, index):
    forgotten = []
    runtime = runtime_for(tmp_path, index, Hub(), forget_mcp=forgotten.append)

    runtime.forget_session("s1")

    assert forgotten == ["s1"]


@pytest.mark.asyncio
async def test_picker_sync_and_deselection_do_not_download_or_delete(tmp_path, index):
    hub = Hub()
    runtime = runtime_for(tmp_path, index, hub)
    assert (await runtime.list_plugins("s1"))[0]["active"] is False
    await runtime.sync.run_now("s1")
    assert hub.downloads == 0
    assert runtime.store_for("s1").get("plugins", "demo") is None
    result = await runtime.set_plugin_active("s1", "demo", True)
    assert result["active"] and result["status"] == "valid"
    root = runtime.store_for("s1").root
    files = {str(p.relative_to(root)): p.read_bytes() for p in root.rglob("*") if p.is_file()}
    cancelled = await runtime.set_plugin_active("s1", "demo", False)
    assert "installed" not in cancelled
    await runtime.sync.run_now("s1")
    assert {str(p.relative_to(root)): p.read_bytes() for p in root.rglob("*") if p.is_file()} == files
    assert not index.get_plugin_selection("s1")
    await runtime.set_plugin_active("s1", "demo", True)
    restored = runtime_for(tmp_path, SessionIndex(tmp_path / "db"), hub)
    assert (await restored.list_plugins("s1"))[0]["active"]
    assert not (await restored.list_plugins("s2"))[0]["active"]
    assert hub.downloads == 1


@pytest.mark.asyncio
async def test_activation_commits_before_preparing_authoritative_home(tmp_path, index):
    runtime = runtime_for(tmp_path, index, Hub())
    original_store_for = runtime.store_for
    home_ready = False

    async def prepare(session_id):
        nonlocal home_ready
        assert session_id == "s1"
        assert index.get_plugin_selection("s1") == {"demo"}
        home_ready = True

    def guarded_store_for(session_id):
        assert home_ready, "a Store must not be created before HOME is prepared"
        return original_store_for(session_id)

    runtime._prepare_session = prepare
    runtime.store_for = guarded_store_for
    result = await runtime.set_plugin_active("s1", "demo", True)
    assert result["active"] and result["status"] == "valid"


@pytest.mark.asyncio
async def test_listing_prepares_authoritative_home_before_opening_a_store(tmp_path, index):
    runtime = runtime_for(tmp_path, index, Hub())
    original_store_for = runtime.store_for
    home_ready = False

    async def prepare(session_id):
        nonlocal home_ready
        assert session_id == "s1"
        home_ready = True

    def guarded_store_for(session_id):
        assert home_ready, "a Store must not be created before HOME is prepared"
        return original_store_for(session_id)

    runtime._prepare_session = prepare
    runtime.store_for = guarded_store_for
    assert (await runtime.list_plugins("s1"))[0]["name"] == "demo"


@pytest.mark.asyncio
async def test_deselection_does_not_prepare_home_or_open_a_store(tmp_path, index):
    runtime = runtime_for(tmp_path, index, Hub())
    index.set_plugin_selected("s1", "demo", True)

    async def unexpected_prepare(session_id):
        raise AssertionError(f"unexpected HOME preparation for {session_id}")

    def unexpected_store_for(session_id):
        raise AssertionError(f"unexpected Store access for {session_id}")

    runtime._prepare_session = unexpected_prepare
    runtime.store_for = unexpected_store_for
    result = await runtime.set_plugin_active("s1", "demo", False)
    assert not result["active"] and index.get_plugin_selection("s1") == set()


@pytest.mark.asyncio
async def test_unsafe_plugin_name_is_rejected_before_selection_or_home_preparation(tmp_path, index):
    runtime = runtime_for(tmp_path, index, Hub())

    async def unexpected_prepare(session_id):
        raise AssertionError(f"unexpected HOME preparation for {session_id}")

    runtime._prepare_session = unexpected_prepare
    with pytest.raises(ValueError, match="非法资源名"):
        await runtime.set_plugin_active("s1", "../escape", True)
    assert index.get_plugin_selection("s1") == set()


@pytest.mark.asyncio
@pytest.mark.parametrize("error", [OSError("home unavailable"), SandboxCreateError("home unavailable")], ids=["os-error", "sandbox-create-error"])
async def test_home_preparation_failure_keeps_selection_without_opening_a_store(tmp_path, index, error):
    runtime = runtime_for(tmp_path, index, Hub())

    async def unavailable_home(session_id):
        raise error

    def unexpected_store_for(session_id):
        raise AssertionError(f"unexpected Store access for {session_id}")

    runtime._prepare_session = unavailable_home
    runtime.store_for = unexpected_store_for
    result = await runtime.set_plugin_active("s1", "demo", True)
    assert result["active"] and result["status"] == "error"
    assert index.get_plugin_selection("s1") == {"demo"}


@pytest.mark.asyncio
async def test_home_preparation_failure_keeps_selected_plugin_cancellable(tmp_path, index):
    runtime = runtime_for(tmp_path, index, Hub())
    index.set_plugin_selected("s1", "demo", True)

    async def unavailable_home(session_id):
        raise OSError(f"home unavailable for {session_id}")

    def unexpected_store_for(session_id):
        raise AssertionError(f"unexpected Store access for {session_id}")

    runtime._prepare_session = unavailable_home
    runtime.store_for = unexpected_store_for
    assert (await runtime.list_plugins("s1"))[0]["active"]
    assert not (await runtime.set_plugin_active("s1", "demo", False))["active"]


@pytest.mark.asyncio
async def test_failed_preparation_keeps_selection_and_retry_recovers(tmp_path, index):
    hub = Hub()
    hub.fail = True
    runtime = runtime_for(tmp_path, index, hub)
    failed = await runtime.set_plugin_active("s1", "demo", True)
    assert failed["active"] and failed["status"] == "error"
    assert index.get_plugin_selection("s1") == {"demo"}
    hub.fail = False
    ready = await runtime.set_plugin_active("s1", "demo", True)
    assert ready["active"] and ready["status"] == "valid"


@pytest.mark.asyncio
async def test_late_preparation_does_not_overwrite_deselection(tmp_path, index):
    hub = Hub()
    hub.release = asyncio.Event()
    runtime = runtime_for(tmp_path, index, hub)
    task = asyncio.create_task(runtime.set_plugin_active("s1", "demo", True))
    await asyncio.wait_for(hub.started.wait(), timeout=2)
    await runtime.set_plugin_active("s1", "demo", False)
    hub.release.set()
    result = await asyncio.wait_for(task, timeout=2)
    assert not result["active"]
    assert index.get_plugin_selection("s1") == set()


@pytest.mark.asyncio
async def test_session_delete_cancels_pending_preparation(tmp_path, index):
    hub = Hub()
    hub.release = asyncio.Event()
    runtime = runtime_for(tmp_path, index, hub)
    task = asyncio.create_task(runtime.set_plugin_active("s1", "demo", True))
    await asyncio.wait_for(hub.started.wait(), timeout=2)
    await runtime.cancel_session("s1")
    with pytest.raises(asyncio.CancelledError):
        await task
    assert runtime.store_for("s1").get("plugins", "demo") is None


@pytest.mark.asyncio
async def test_slow_bh_list_cannot_restore_a_cancelled_selection(tmp_path, index):
    hub = Hub()
    started, release = asyncio.Event(), asyncio.Event()
    original = hub.installed
    async def slow_list():
        started.set()
        await release.wait()
        return await original()
    hub.installed = slow_list
    runtime = runtime_for(tmp_path, index, hub)
    task = asyncio.create_task(runtime.set_plugin_active("s1", "demo", True))
    await asyncio.wait_for(started.wait(), timeout=2)
    await runtime.set_plugin_active("s1", "demo", False)
    release.set()
    assert not (await asyncio.wait_for(task, timeout=2))["active"]
    assert not index.get_plugin_selection("s1")


@pytest.mark.asyncio
async def test_recovery_after_selection_commit_exposes_unprepared_selection(tmp_path, index):
    index.set_plugin_selected("s1", "demo", True)
    hub = Hub()
    restored = runtime_for(tmp_path, SessionIndex(tmp_path / "db"), hub)
    plugin = (await restored.list_plugins("s1"))[0]
    assert plugin["active"] and plugin["status"] == "not_prepared"
    assert hub.downloads == 0
    retried = await restored.set_plugin_active("s1", "demo", True)
    assert retried["active"] and retried["status"] == "valid"


@pytest.mark.asyncio
async def test_listing_reports_a_broken_prepared_projection_without_restoring_it(tmp_path, index):
    runtime = runtime_for(tmp_path, index, Hub())
    assert (await runtime.set_plugin_active("s1", "demo", True))["status"] == "valid"
    skill = runtime.store_for("s1").skill_root() / "demo" / "greet" / "SKILL.md"
    skill.unlink()

    listed = (await runtime.list_plugins("s1"))[0]
    assert listed["active"] and listed["status"] == "error"
    assert not skill.exists()


@pytest.mark.asyncio
async def test_listing_does_not_follow_a_symlinked_skills_parent_for_projection(tmp_path, index):
    runtime = runtime_for(tmp_path, index, Hub())
    await runtime.set_plugin_active("s1", "demo", True)
    store = runtime.store_for("s1")
    skills = store.skill_root()
    outside = tmp_path / "outside-skills"
    skills.rename(outside)
    skills.symlink_to(outside, target_is_directory=True)

    listed = (await runtime.list_plugins("s1"))[0]

    assert listed["status"] == "error"
    assert listed["projected"] is False


@pytest.mark.asyncio
async def test_listing_drops_stale_valid_status_when_the_prepared_package_is_gone(tmp_path, index):
    runtime = runtime_for(tmp_path, index, Hub())
    await runtime.set_plugin_active("s1", "demo", True)
    store = runtime.store_for("s1")
    assert store.meta("plugins", "demo")["state"] == "published"
    shutil.rmtree(store.dir("plugins", "demo"))

    listed = (await runtime.list_plugins("s1"))[0]

    assert listed["active"] and listed["status"] == "not_prepared"
    assert listed["reason"] is None


@pytest.mark.asyncio
async def test_listing_reads_plugin_status_ledger_once_for_all_rows(tmp_path, index, monkeypatch):
    from blade_agent.host.resources.store import ResourceStore

    class TwoPluginHub(Hub):
        async def installed(self):
            return [InstalledItem("plugins", name, "d1", {}) for name in ("demo", "other")]

    calls = 0
    original = ResourceStore.plugin_statuses

    def counted(self):
        nonlocal calls
        calls += 1
        return original(self)

    monkeypatch.setattr(ResourceStore, "plugin_statuses", counted)
    runtime = runtime_for(tmp_path, index, TwoPluginHub())

    assert [item["name"] for item in await runtime.list_plugins("s1")] == ["demo", "official-doc-proofread", "other"]
    assert calls == 1


@pytest.mark.asyncio
async def test_listing_uses_one_selected_snapshot_for_all_rows(tmp_path, index):
    class TwoPluginHub(Hub):
        async def installed(self):
            return [InstalledItem("plugins", name, "d1", {}) for name in ("demo", "other")]

    runtime = runtime_for(tmp_path, index, TwoPluginHub())
    calls = 0
    original = runtime._plugin_selection

    def counted(session_id):
        nonlocal calls
        calls += 1
        return original(session_id)

    runtime._plugin_selection = counted
    await runtime.list_plugins("s1")

    assert calls == 1


@pytest.mark.asyncio
async def test_listing_degrades_manifest_io_failure_to_selected_plugin_error(tmp_path, index, monkeypatch):
    from blade_agent.host.resources import runtime as runtime_module

    runtime = runtime_for(tmp_path, index, Hub())
    await runtime.set_plugin_active("s1", "demo", True)
    monkeypatch.setattr(
        runtime_module, "validate_plugin_manifest_bytes",
        lambda *args, **kwargs: (_ for _ in ()).throw(OSError("package unavailable")),
    )
    listed = (await runtime.list_plugins("s1"))[0]
    assert listed["active"] and listed["status"] == "error"


@pytest.mark.asyncio
async def test_hub_outage_keeps_selected_plugin_available_for_deselection(tmp_path, index):
    hub = Hub()
    runtime = runtime_for(tmp_path, index, hub)
    await runtime.set_plugin_active("s1", "demo", True)

    async def unavailable():
        raise HubError("BH unavailable")

    hub.installed = unavailable
    listed = await runtime.list_plugins("s1")
    assert next(item for item in listed if item["name"] == "official-doc-proofread")["installed"] is True
    assert [item for item in listed if item["name"] == "demo"] == [
        {
            "name": "demo", "display_name": None, "icon": None, "config": "not_required",
            "installed": None, "active": True,
            "projected": True, "projection_source": "session_activation",
            "status": "error", "reason": "插件列表暂不可用，请重试",
        }
    ]
    result = await runtime.set_plugin_active("s1", "demo", False)
    assert not result["active"] and index.get_plugin_selection("s1") == set()


@pytest.mark.asyncio
async def test_delete_rollback_allows_plugin_preparation_again(tmp_path, index):
    hub = Hub()
    runtime = runtime_for(tmp_path, index, hub)
    runtime.sync.state("s1")
    await runtime.cancel_session("s1")
    runtime.uncancel_session("s1")
    result = await runtime.set_plugin_active("s1", "demo", True)
    assert result["active"] and result["status"] == "valid"
    assert hub.downloads == 1


@pytest.mark.asyncio
async def test_interrupted_delete_drains_before_reopening_session(tmp_path, index):
    runtime = runtime_for(tmp_path, index, Hub())
    runtime.sync.state("s1")
    started, release = asyncio.Event(), asyncio.Event()
    original = runtime.sync.cancel
    async def slow_cancel(sid):
        started.set()
        await release.wait()
        await original(sid)
    runtime.sync.cancel = slow_cancel
    deletion = asyncio.create_task(runtime.cancel_session("s1"))
    await asyncio.wait_for(started.wait(), timeout=2)
    deletion.cancel()
    await asyncio.sleep(0)
    assert "s1" in runtime._closing_sessions
    assert not deletion.done()
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(deletion, timeout=2)
    assert "s1" not in runtime._closing_sessions
    assert (await runtime.set_plugin_active("s1", "demo", True))["status"] == "valid"


@pytest.mark.asyncio
async def test_skill_lock_timeout_retains_selection_and_reports_unavailable(tmp_path, index):
    from blade_agent.host.session_skill_mutation import SessionSkillMutationLockTimeout
    runtime = runtime_for(tmp_path, index, Hub())
    def busy(sid, mutate):
        raise SessionSkillMutationLockTimeout("another worker holds the lock")
    runtime._session_skill_mutation = busy
    result = await runtime.set_plugin_active("s1", "demo", True)
    assert result["active"] and result["status"] == "error"


@pytest.mark.asyncio
async def test_other_worker_delete_prevents_late_download_recreating_files(tmp_path, index):
    import shutil
    hub = Hub()
    hub.release = asyncio.Event()
    runtime = runtime_for(tmp_path, index, hub)
    other_index = SessionIndex(tmp_path / "db")
    other = runtime_for(tmp_path, other_index, hub)
    activation = asyncio.create_task(runtime.set_plugin_active("s1", "demo", True))
    await asyncio.wait_for(hub.started.wait(), timeout=2)
    await other.cancel_session("s1")
    assert other_index.delete("s1")
    store = other.store_for("s1")
    shutil.rmtree(store.root, ignore_errors=True)
    shutil.rmtree(store.meta_root, ignore_errors=True)
    hub.release.set()
    with pytest.raises(ValueError, match="会话不存在"):
        await asyncio.wait_for(activation, timeout=2)
    assert not store.root.exists()
    assert not store.meta_root.exists()


@pytest.mark.asyncio
async def test_long_plugin_write_does_not_block_another_session(tmp_path, index):
    import threading
    started, release = threading.Event(), threading.Event()
    def slow_write():
        started.set()
        assert release.wait(timeout=2), "another session was blocked by file preparation"
    writer = asyncio.create_task(asyncio.to_thread(index.run_plugin_mutation, "s1", slow_write))
    assert await asyncio.to_thread(started.wait, 2)
    try:
        other = SessionIndex(tmp_path / "db")
        await asyncio.wait_for(asyncio.to_thread(other.set_plugin_selected, "s2", "demo", True), timeout=1)
    finally:
        release.set()
        await writer
    assert other.get_plugin_selection("s2") == {"demo"}


@pytest.mark.asyncio
async def test_rest_plugin_routes_resolve_pat_from_current_bearer(tmp_path, index, monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock
    from blade_agent.server.auth import AuthenticatedUser
    from blade_agent.server.routes import registry, resources

    runtime = runtime_for(tmp_path, index, Hub())
    runtime._token_for = lambda sid: asyncio.sleep(0, result=None)
    seen_tokens = []
    hub = Hub()
    def client(token):
        seen_tokens.append(token)
        return hub
    runtime.sync._client_factory = client
    resolver = AsyncMock(return_value="resolved-pat")
    monkeypatch.setattr(registry, "get_registry_pat_for_user_async", resolver)
    monkeypatch.setattr(resources, "get_engine", lambda: SimpleNamespace(resources=runtime))
    monkeypatch.setattr(resources, "_get_owned_session", lambda engine, sid, uid: index.get(sid))
    auth = AuthenticatedUser(user_id="ba-user", username="user", avatar_url=None, token="current-bearer")
    assert (await resources.list_session_plugins("s1", auth))["plugins"][0]["installed"]
    await resources.set_session_plugin_activation("s1", "demo", resources.PluginActivationRequest(active=True), auth)
    resolver.assert_awaited_with("ba-user", bearer_token="current-bearer")
    assert seen_tokens and set(seen_tokens) == {"resolved-pat"}
    resolver.reset_mock()
    await resources.set_session_plugin_activation("s1", "demo", resources.PluginActivationRequest(active=False), auth)
    resolver.assert_not_awaited()


@pytest.mark.asyncio
async def test_hub_malformed_json_is_an_availability_failure(monkeypatch):
    import httpx
    from blade_agent.host.resources import hub as hub_module

    original = httpx.Client
    transport = httpx.MockTransport(lambda request: httpx.Response(200, content=b"not json"))
    monkeypatch.setattr(hub_module.httpx, "Client", lambda **kwargs: original(transport=transport, **kwargs))
    with pytest.raises(HubError, match="JSON"):
        await hub_module.HubClient("pat", base_url="https://hub.example").installed()


@pytest.mark.asyncio
async def test_concurrent_first_activation_does_not_replace_prepared_content(tmp_path, index):
    first_hub, second_hub = Hub(), Hub()
    first_hub.release, second_hub.release = asyncio.Event(), asyncio.Event()
    first = runtime_for(tmp_path, index, first_hub)
    second = runtime_for(tmp_path, SessionIndex(tmp_path / "db"), second_hub)
    first_task = asyncio.create_task(first.set_plugin_active("s1", "demo", True))
    second_task = asyncio.create_task(second.set_plugin_active("s1", "demo", True))
    await asyncio.wait_for(asyncio.gather(first_hub.started.wait(), second_hub.started.wait()), timeout=2)
    first_hub.release.set()
    await first_task
    skill = first.store_for("s1").skill_root() / "demo" / "greet" / "SKILL.md"
    skill.write_text("user edit")
    second_hub.release.set()
    await second_task
    assert skill.read_text() == "user edit"


@pytest.mark.asyncio
async def test_reuse_revalidates_manifest_without_overwriting_user_content(tmp_path, index):
    runtime = runtime_for(tmp_path, index, Hub())
    await runtime.set_plugin_active("s1", "demo", True)
    manifest = runtime.store_for("s1").dir("plugins", "demo") / "plugin.json"
    original = manifest.read_bytes()
    manifest.unlink()
    missing = await runtime.set_plugin_active("s1", "demo", True)
    assert missing["active"] and missing["status"] == "error"
    assert not manifest.exists()
    manifest.write_text("not json")
    invalid = await runtime.set_plugin_active("s1", "demo", True)
    assert invalid["active"] and invalid["status"] == "error"
    assert manifest.read_text() == "not json"
    manifest.write_bytes(original)
    assert (await runtime.set_plugin_active("s1", "demo", True))["status"] == "valid"


@pytest.mark.asyncio
async def test_retry_publishes_existing_targets_without_reinstalling_plugin_files(tmp_path, index, monkeypatch):
    from blade_agent.host.resources.store import ResourceStore

    original = ResourceStore._write_plugin_record

    def fail_publication(self, record):
        if record["state"] == "published":
            raise OSError("metadata volume full")
        return original(self, record)

    monkeypatch.setattr(ResourceStore, "_write_plugin_record", fail_publication)
    hub = Hub()
    runtime = runtime_for(tmp_path, index, hub)
    first = await runtime.set_plugin_active("s1", "demo", True)
    assert first["active"] and first["status"] == "error"
    store = runtime.store_for("s1")
    assert store.meta("plugins", "demo")["state"] == "staging"
    skill = store.skill_root() / "demo" / "greet" / "SKILL.md"
    assert skill.is_file()
    skill.write_text("user edit", encoding="utf-8")

    hub.digest = "d2"
    monkeypatch.setattr(ResourceStore, "_write_plugin_record", original)
    second = await runtime.set_plugin_active("s1", "demo", True)
    assert second["active"] and second["status"] == "valid"
    assert skill.read_text(encoding="utf-8") == "user edit"
    assert store.meta("plugins", "demo")["digest"] == "d1"
    assert hub.downloads == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("hub_digest", ["", "d2"])
async def test_staging_retry_never_downloads_when_pinned_cache_is_gone(tmp_path, index, monkeypatch, hub_digest):
    from blade_agent.host.resources.store import ResourceStore

    original = ResourceStore._write_plugin_record

    def fail_publication(self, record):
        if record["state"] == "published":
            raise OSError("metadata volume full")
        return original(self, record)

    monkeypatch.setattr(ResourceStore, "_write_plugin_record", fail_publication)
    hub = Hub()
    hub.digest = ""
    runtime = runtime_for(tmp_path, index, hub)
    assert (await runtime.set_plugin_active("s1", "demo", True))["status"] == "error"
    store = runtime.store_for("s1")
    shutil.rmtree(store.plugin_cache_root / "plugins" / "demo")
    hub.digest = hub_digest
    monkeypatch.setattr(ResourceStore, "_write_plugin_record", original)

    result = await runtime.set_plugin_active("s1", "demo", True)

    assert result["active"] and result["status"] == "error"
    assert store.meta("plugins", "demo")["state"] == "staging"
    assert store.meta("plugins", "demo")["digest"] == ""
    assert hub.downloads == 1


@pytest.mark.asyncio
async def test_unsupported_nofollow_descriptor_ops_return_plugin_error(tmp_path, index, monkeypatch):
    from blade_agent.host.resources.store import ResourceStore

    runtime = runtime_for(tmp_path, index, Hub())
    monkeypatch.setattr(ResourceStore, "_directory_flags", staticmethod(
        lambda: (_ for _ in ()).throw(NotImplementedError("windows"))
    ))

    result = await runtime.set_plugin_active("s1", "demo", True)

    assert result["active"] and result["status"] == "error"


@pytest.mark.asyncio
async def test_readiness_rejects_deleted_trusted_projection_leaf(tmp_path, index):
    runtime = runtime_for(tmp_path, index, Hub())
    await runtime.set_plugin_active("s1", "demo", True)
    leaf = runtime.store_for("s1").skill_root() / "demo" / "greet" / "extra.py"
    leaf.write_text("extra")
    record = runtime.store_for("s1").meta("plugins", "demo")
    record["projection_files"].append("greet/extra.py")
    runtime.store_for("s1")._write_plugin_record(record)
    leaf.unlink()
    assert (await runtime.list_plugins("s1"))[0]["status"] == "error"


@pytest.mark.asyncio
async def test_readiness_rejects_oversized_projected_skill(tmp_path, index):
    from blade_agent.host.resources.limits import LIMITS

    runtime = runtime_for(tmp_path, index, Hub())
    await runtime.set_plugin_active("s1", "demo", True)
    skill = runtime.store_for("s1").skill_root() / "demo" / "greet" / "SKILL.md"
    skill.write_bytes(b"x" * (LIMITS.skill_read_bytes + 1))
    listed = (await runtime.list_plugins("s1"))[0]
    assert listed["active"] and listed["status"] == "error"


@pytest.mark.asyncio
async def test_readiness_rejects_symlinked_package_root_and_unsupported_descriptor_io(tmp_path, index, monkeypatch):
    runtime = runtime_for(tmp_path, index, Hub())
    await runtime.set_plugin_active("s1", "demo", True)
    store = runtime.store_for("s1")
    package = store.dir("plugins", "demo")
    target = tmp_path / "outside-package"
    package.rename(target)
    package.symlink_to(target, target_is_directory=True)
    assert (await runtime.list_plugins("s1"))[0]["status"] == "error"

    package.unlink()
    target.rename(package)
    monkeypatch.setattr(ResourceRuntime, "_read_projected_skill_utf8", lambda *args, **kwargs: (_ for _ in ()).throw(NotImplementedError))
    assert (await runtime.list_plugins("s1"))[0]["status"] == "error"


@pytest.mark.asyncio
async def test_readiness_rejects_symlinked_plugin_parent(tmp_path, index):
    runtime = runtime_for(tmp_path, index, Hub())
    await runtime.set_plugin_active("s1", "demo", True)
    store = runtime.store_for("s1")
    plugins = store.root / "plugins"
    outside = tmp_path / "outside-plugins"
    plugins.rename(outside)
    plugins.symlink_to(outside, target_is_directory=True)

    assert (await runtime.list_plugins("s1"))[0]["status"] == "error"


@pytest.mark.asyncio
async def test_readiness_caps_total_bytes_across_projected_skills(tmp_path, index):
    from blade_agent.host.resources.limits import LIMITS

    runtime = runtime_for(tmp_path, index, Hub())
    store = runtime.store_for("s1")
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w") as archive:
        archive.writestr("plugin.json", json.dumps({
            "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", "name": "demo",
        }))
        archive.writestr("skills/greet/SKILL.md", "greet")
        archive.writestr("skills/other/SKILL.md", "other")
    trusted_package = store.cache_put("plugins", "demo", "d1", data.getvalue())
    store.install("plugins", "demo", "d1", trusted_package)
    half = LIMITS.skill_read_bytes // 2 + 1
    (store.skill_root() / "demo" / "greet" / "SKILL.md").write_bytes(b"x" * half)
    (store.skill_root() / "demo" / "other" / "SKILL.md").write_bytes(b"y" * half)
    index.set_plugin_selected("s1", "demo", True)

    assert (await runtime.list_plugins("s1"))[0]["status"] == "error"


@pytest.mark.asyncio
async def test_reuse_requires_declared_skills_to_remain_readable_without_restoring_them(tmp_path, index):
    runtime = runtime_for(tmp_path, index, Hub())
    assert (await runtime.set_plugin_active("s1", "demo", True))["status"] == "valid"
    skill = runtime.store_for("s1").skill_root() / "demo" / "greet" / "SKILL.md"

    skill.write_text("plain user edit without frontmatter", encoding="utf-8")
    assert (await runtime.set_plugin_active("s1", "demo", True))["status"] == "valid"
    assert skill.read_text(encoding="utf-8") == "plain user edit without frontmatter"

    skill.unlink()
    missing = await runtime.set_plugin_active("s1", "demo", True)
    assert missing["active"] and missing["status"] == "error"
    assert not skill.exists()

    skill.write_bytes(b"\xff")
    unreadable = await runtime.set_plugin_active("s1", "demo", True)
    assert unreadable["active"] and unreadable["status"] == "error"
    assert skill.read_bytes() == b"\xff"

    skill.unlink()
    outside = tmp_path / "outside-skill.md"
    outside.write_text("outside content", encoding="utf-8")
    skill.symlink_to(outside)
    linked = await runtime.set_plugin_active("s1", "demo", True)
    assert linked["active"] and linked["status"] == "error"
    assert outside.read_text(encoding="utf-8") == "outside content"

    source = runtime.store_for("s1").dir("plugins", "demo") / "skills" / "greet" / "SKILL.md"
    source.unlink()
    skill.unlink()
    listed = (await runtime.list_plugins("s1"))[0]
    assert listed["active"] and listed["status"] == "error"


@pytest.mark.asyncio
async def test_reuse_allows_mcp_only_plugin_without_a_skill_projection(tmp_path, index):
    class McpOnlyHub(Hub):
        async def download(self, kind, name):
            self.downloads += 1
            data = io.BytesIO()
            with zipfile.ZipFile(data, "w") as archive:
                archive.writestr("plugin.json", json.dumps({
                    "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", "name": name,
                }))
                archive.writestr("mcp.json", json.dumps({
                    "$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
                    "mcpServers": {"clock": {"type": "stdio", "command": "clock"}},
                }))
            return data.getvalue()

    runtime = runtime_for(tmp_path, index, McpOnlyHub())
    result = await runtime.set_plugin_active("s1", "demo", True)
    assert result["active"] and result["status"] == "valid"


@pytest.mark.asyncio
@pytest.mark.parametrize("download_fails", [False, True], ids=["ready-ledger-error", "download-and-ledger-error"])
async def test_status_write_failure_still_returns_committed_selection(tmp_path, index, monkeypatch, download_fails):
    from blade_agent.host.resources.store import ResourceStore
    hub = Hub()
    hub.fail = download_fails
    runtime = runtime_for(tmp_path, index, hub)
    def unavailable(*args, **kwargs):
        raise OSError("status volume full")
    monkeypatch.setattr(ResourceStore, "set_plugin_status", unavailable)
    result = await runtime.set_plugin_active("s1", "demo", True)
    assert result["active"] and result["status"] == "error"
    assert index.get_plugin_selection("s1") == {"demo"}


@pytest.mark.asyncio
async def test_plugin_cap_is_rechecked_before_concurrent_packages_reach_disk(tmp_path, index, monkeypatch):
    from dataclasses import replace
    from blade_agent.host.resources import runtime as runtime_module
    monkeypatch.setattr(runtime_module, "LIMITS", replace(runtime_module.LIMITS, account_resources_per_kind=1))
    class ManyHub(Hub):
        async def installed(self):
            return [InstalledItem("plugins", name, "d1", {}) for name in ("demo", "other")]
        async def download(self, kind, name):
            self.downloads += 1
            self.started.set()
            await self.release.wait()
            return package(name)
    first_hub, second_hub = ManyHub(), ManyHub()
    first_hub.release, second_hub.release = asyncio.Event(), asyncio.Event()
    first = runtime_for(tmp_path, index, first_hub)
    second = runtime_for(tmp_path, SessionIndex(tmp_path / "db"), second_hub)
    tasks = [asyncio.create_task(first.set_plugin_active("s1", "demo", True)),
             asyncio.create_task(second.set_plugin_active("s1", "other", True))]
    await asyncio.wait_for(asyncio.gather(first_hub.started.wait(), second_hub.started.wait()), timeout=2)
    first_hub.release.set()
    assert (await tasks[0])["status"] == "valid"
    second_hub.release.set()
    refused = await tasks[1]
    assert refused["active"] and refused["status"] == "error" and "上限" in refused["reason"]
    store = first.store_for("s1")
    assert len(store.list("plugins")) == 1
    assert store.cached("plugins", "other", "d1") is None
    before = second_hub.downloads
    await second.set_plugin_active("s1", "other", True)
    assert second_hub.downloads == before


@pytest.mark.asyncio
async def test_staging_records_consume_the_plugin_preparation_cap(tmp_path, index, monkeypatch):
    from dataclasses import replace
    from blade_agent.host.resources import runtime as runtime_module
    from blade_agent.host.resources.store import ResourceStore

    monkeypatch.setattr(runtime_module, "LIMITS", replace(runtime_module.LIMITS, account_resources_per_kind=1))

    class TwoPluginHub(Hub):
        async def installed(self):
            return [InstalledItem("plugins", name, "d1", {}) for name in ("demo", "other")]

        async def download(self, kind, name):
            self.downloads += 1
            return package(name)

    original = ResourceStore._write_plugin_record

    def fail_demo_publication(self, record):
        if record["name"] == "demo" and record["state"] == "published":
            raise OSError("metadata unavailable")
        return original(self, record)

    monkeypatch.setattr(ResourceStore, "_write_plugin_record", fail_demo_publication)
    hub = TwoPluginHub()
    runtime = runtime_for(tmp_path, index, hub)
    assert (await runtime.set_plugin_active("s1", "demo", True))["status"] == "error"
    assert runtime.store_for("s1").plugin_preparation_count() == 1

    refused = await runtime.set_plugin_active("s1", "other", True)

    assert refused["active"] and refused["status"] == "error" and "上限" in refused["reason"]
    assert hub.downloads == 1
    assert runtime.store_for("s1").cached("plugins", "other", "d1") is None
    other = next(item for item in await runtime.list_plugins("s1") if item["name"] == "other")
    assert other["status"] == "error" and "上限" in other["reason"]

    monkeypatch.setattr(ResourceStore, "_write_plugin_record", original)
    retried = await runtime.set_plugin_active("s1", "demo", True)
    assert retried["active"] and retried["status"] == "valid"


@pytest.mark.asyncio
@pytest.mark.parametrize("absolute", [False, True], ids=["parent-segment", "absolute"])
async def test_hub_names_are_rejected_before_projection_paths_are_probed(tmp_path, index, absolute):
    hub = Hub()
    runtime = runtime_for(tmp_path, index, hub)
    outside = runtime.store_for("s1").skill_root().parent / "outside"
    outside.mkdir(parents=True)
    bad_name = str(outside) if absolute else "../outside"
    async def malformed():
        return [InstalledItem("plugins", bad_name, "d1", {})]
    hub.installed = malformed
    from unittest.mock import AsyncMock, Mock
    publisher = Mock(installed=AsyncMock())
    runtime._go_plugins = publisher
    entries = await runtime.list_plugins("s1")
    assert [(item["name"], item["config"]) for item in entries] == [("official-doc-proofread", "not_required")]
    assert (await runtime.set_plugin_active("s1", "official-doc-proofread", True))["status"] == "valid"
    publisher.installed.assert_not_awaited()
    assert hub.downloads == 0


def test_unchanged_plugin_selection_does_not_update(index):
    engine = index._sessionmaker.kw["bind"]
    updates = []
    def observe(_conn, _cursor, statement, *_args):
        if statement.lstrip().upper().startswith("UPDATE"):
            updates.append(statement)
    sa.event.listen(engine, "before_cursor_execute", observe)
    try:
        assert index.set_plugin_selected("s1", "a", False) == set()
        assert updates == []
        assert index.set_plugin_selected("s1", "a", True) == {"a"}
        assert len(updates) == 1
        updates.clear()
        assert index.set_plugin_selected("s1", "a", True) == {"a"}
        assert index.set_plugin_selected("s1", "b", False) == {"a"}
        assert updates == []
        assert index.set_plugin_selected("s1", "a", False) == set()
        assert len(updates) == 1
    finally:
        sa.event.remove(engine, "before_cursor_execute", observe)


@pytest.mark.asyncio
async def test_bundled_proofreader_prepares_real_package_without_hub(tmp_path, index):
    name = "official-doc-proofread"
    runtime = runtime_for(tmp_path, index, Hub())

    async def unexpected_token():
        pytest.fail("bundled package activation must not need a registry credential")

    assert index.get_plugin_selection("s1") == set()
    result = await runtime.set_plugin_active("s1", name, True, registry_token_for=unexpected_token)
    assert result["status"] == "valid"
    store = runtime.store_for("s1")
    projected = store.skill_root() / name / name / "SKILL.md"
    assert projected.is_file()
    projected.unlink()
    result = await runtime.set_plugin_active("s1", name, True, registry_token_for=unexpected_token)
    assert result["status"] == "error"


@pytest.mark.asyncio
async def test_sync_publishes_complete_store_response_even_above_preparation_limit(tmp_path, index):
    from unittest.mock import AsyncMock, Mock

    hub = Hub()
    items = [InstalledItem("plugins", f"demo-{n}", "store-digest", {}) for n in range(14)]
    hub.installed = AsyncMock(return_value=items)
    runtime = runtime_for(tmp_path, index, hub)
    publisher = Mock(installed=AsyncMock())
    runtime._go_plugins = publisher
    await runtime.sync.run_now("s1")
    publisher.installed.assert_awaited_once_with("s1", items)
    assert hub.downloads == 0
