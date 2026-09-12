"""插件配置契约:包内 JSON Schema 声明与用户 Home 钥匙串文件。"""

from __future__ import annotations

import asyncio
import io
import json
import threading
import zipfile
from pathlib import Path

import pytest

from blade_agent.host.resources.fetch import PackageError
from blade_agent.host.resources import plugin_config
from blade_agent.host.resources.plugin_config import (
    CONFIG_SCHEMA_RELATIVE,
    PluginConfigChannelError,
    PluginConfigConflict,
    PluginConfigInvalid,
    PluginConfigService,
    PluginConfigUnavailable,
    PluginConfigUnsupported,
    SandboxUserHomeChannel,
    build_config_schema,
    mask_secrets,
    user_config_path,
    validation_errors,
)
from blade_agent.host.resources.store import ResourceStore

DIALECT = "https://json-schema.org/draft/2020-12/schema"

LOGIN_SCHEMA = {
    "$schema": DIALECT,
    "type": "object",
    "title": "登录配置",
    "properties": {
        "login": {
            "type": "object",
            "title": "登录方式",
            "properties": {
                "mode": {"type": "string", "enum": ["password", "token"], "default": "password"},
                "username": {"type": "string", "minLength": 1},
                "password": {"type": "string", "writeOnly": True},
                "token": {"type": "string", "writeOnly": True},
            },
        },
        "remember": {"type": "boolean"},
        "scopes": {"type": "array", "items": {"type": "string"}},
        "limits": {"type": "object", "properties": {"rpm": {"type": "integer"}}},
        "note": {"type": ["string", "null"]},
    },
    "required": ["login"],
    "oneOf": [
        {"properties": {"login": {"required": ["username", "password"]}}},
        {"properties": {"login": {"required": ["token"]}}},
    ],
}


def package_bytes(name: str = "demo", **files: str) -> bytes:
    manifest = {
        "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
        "name": name,
    }
    contents = {"plugin.json": json.dumps(manifest)}
    contents.update(files)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as archive:
        for relative, text in contents.items():
            archive.writestr(relative, text)
    return buf.getvalue()


def store_with(tmp_path: Path, *, name: str = "demo", **files: str) -> ResourceStore:
    store = ResourceStore(
        tmp_path / "state",
        tmp_path / "cache",
        meta_root=tmp_path / "meta",
        plugin_cache_root=tmp_path / "meta" / "registry-cache",
    )
    cached = store.cache_put("plugins", name, "d1", package_bytes(name, **files))
    store.install("plugins", name, "d1", cached)
    return store


class FakeChannel:
    """In-memory stand-in for the sandbox user Home; records every operation."""

    def __init__(self, files: dict[str, bytes] | None = None) -> None:
        self.files = dict(files or {})
        self.writes: list[str] = []
        self.fail_write = False

    async def read_bytes(self, path: str) -> bytes | None:
        return self.files.get(path)

    async def write_atomic(self, path: str, content: bytes) -> None:
        self.writes.append(path)
        if self.fail_write:
            raise PluginConfigChannelError("用户配置写入失败")
        self.files[path] = content


def service_for(
    store: ResourceStore,
    channel: FakeChannel,
    *,
    lock_root: Path | None = None,
) -> PluginConfigService:
    return PluginConfigService(
        store_for=lambda session_id: store,
        channel_for=lambda session_id: channel,
        lock_root_for=(lambda session_id: lock_root) if lock_root else (lambda session_id: None),
    )


@pytest.mark.asyncio
async def test_cancelled_flock_acquisition_still_releases_the_acquired_descriptor(tmp_path, monkeypatch):
    entered = threading.Event()
    finish = threading.Event()
    released = []

    def acquire(_):
        entered.set()
        assert finish.wait(2)
        return 123

    monkeypatch.setattr(plugin_config, "_acquire_flock", acquire)
    monkeypatch.setattr(plugin_config, "_release_flock", lambda fd, _: released.append(fd))
    service = service_for(store_with(tmp_path, **schema_of()), FakeChannel(), lock_root=tmp_path / "locks")

    async def work():
        async with service._mutex("s1", "demo"):
            pytest.fail("cancelled caller must not enter the critical section")

    task = asyncio.create_task(work())
    try:
        assert await asyncio.to_thread(entered.wait, 2)
        task.cancel()
    finally:
        finish.set()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, 2)
    assert released == [123]


def schema_of(name: str = "demo", document: dict | None = None):
    return {
        CONFIG_SCHEMA_RELATIVE: json.dumps(document or LOGIN_SCHEMA),
        **({"plugin.json": json.dumps({
            "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
            "name": name,
        })}),
    }


def test_missing_containers_follow_schema_not_numeric_property_names(tmp_path):
    document = {"type": "object", "properties": {
        "codes": {"type": "object", "properties": {"0": {"type": "string"}}},
        "accounts": {"type": "array", "items": {"type": "object", "properties": {
            "token": {"$ref": "#/$defs/secret"},
        }}},
    }, "$defs": {"secret": {"type": "string", "writeOnly": True}}}
    store = store_with(tmp_path, **schema_of(document=document))
    channel = FakeChannel()
    service = service_for(store, channel)
    state = asyncio.run(service.update("s1", "demo", expected_revision=None, set_values=[
        {"path": "/codes/0", "value": "zero"},
        {"path": "/accounts/0/token", "value": "secret"},
    ], remove=["/missing/child"]))
    assert state.values == {"codes": {"0": "zero"}, "accounts": [{}]}
    assert state.write_only == ["/accounts/0/token"]
    assert json.loads(channel.files[user_config_path("demo")])["accounts"] == [{"token": "secret"}]


# ------------------------------------------------------------ 声明


def test_plugin_without_declaration_keeps_original_behaviour(tmp_path):
    store = store_with(tmp_path)
    channel = FakeChannel()
    service = service_for(store, channel)

    assert service.declare("s1", "demo") == "not_required"
    state = asyncio.run(service.read("s1", "demo"))
    assert state.state == "not_required" and state.schema is None
    assert channel.writes == []


def test_declared_schema_is_reported_by_state_and_list(tmp_path):
    store = store_with(tmp_path, **schema_of())
    channel = FakeChannel()
    service = service_for(store, channel)

    assert service.declare("s1", "demo") == "unchecked"
    state = asyncio.run(service.read("s1", "demo"))
    assert state.state == "required"
    assert state.schema is not None and state.schema["title"] == "登录配置"
    assert state.revision is None
    assert channel.writes == []


def test_unprepared_package_cannot_declare_configuration(tmp_path):
    store = ResourceStore(tmp_path / "state", tmp_path / "cache", meta_root=tmp_path / "meta")
    service = service_for(store, FakeChannel())

    assert service.declare("s1", "demo") == "unchecked"
    with pytest.raises(PluginConfigUnavailable):
        asyncio.run(service.read("s1", "demo"))


def test_unsupported_declarations_are_located_not_silently_dropped(tmp_path):
    with pytest.raises(PluginConfigUnsupported, match="Draft 2020-12"):
        build_config_schema(
            {"type": "object", "$schema": "http://json-schema.org/draft-07/schema#"},
            tmp_path,
            plugin="demo",
        )
    with pytest.raises(PluginConfigUnsupported, match="JSON object"):
        build_config_schema([], tmp_path, plugin="demo")


def test_write_only_outside_properties_is_refused(tmp_path):
    # 数组元素本身就是秘密：没有属性名可以定位，宁可拒绝也不冒险回显。
    for document in (
        {"type": "array", "items": {"type": "string", "writeOnly": True}},
        {
            "type": "object",
            "properties": {"tokens": {"type": "array", "items": {"writeOnly": True}}},
        },
        {"type": "object", "additionalProperties": {"writeOnly": True}},
    ):
        with pytest.raises(PluginConfigUnsupported, match="无法定位"):
            build_config_schema(document, tmp_path, plugin="demo")


def test_write_only_behind_an_open_object_is_still_masked(tmp_path):
    document = {
        "type": "object",
        "additionalProperties": {
            "type": "object",
            "properties": {"token": {"type": "string", "writeOnly": True}},
        },
    }
    schema = build_config_schema(document, tmp_path, plugin="demo")
    masked, filled = mask_secrets(schema, {"crm": {"host": "h", "token": "t"}})
    assert masked == {"crm": {"host": "h"}}
    assert filled == ["/crm/token"]


def test_package_local_refs_resolve_and_external_refs_are_refused(tmp_path):
    store = store_with(
        tmp_path,
        **{
            CONFIG_SCHEMA_RELATIVE: json.dumps({
                "$schema": DIALECT,
                "type": "object",
                "required": ["login"],
                "properties": {"login": {"$ref": "login.json"}},
            }),
            f"{CONFIG_SCHEMA_RELATIVE.rsplit('/', 1)[0]}/login.json": json.dumps({
                "type": "object",
                "required": ["password"],
                "properties": {"password": {"type": "string", "writeOnly": True}},
            }),
        },
    )
    service = service_for(store, FakeChannel())
    state = asyncio.run(service.read("s1", "demo"))
    assert state.state == "required"

    outside = store_with(
        tmp_path / "outside",
        **{
            CONFIG_SCHEMA_RELATIVE: json.dumps({
                "$schema": DIALECT,
                "type": "object",
                "properties": {"login": {"$ref": "https://example.com/login.json"}},
            }),
        },
    )
    state = asyncio.run(service_for(outside, FakeChannel()).read("s1", "demo"))
    assert state.state == "error" and "引用" in (state.reason or "")


def test_missing_package_local_ref_is_a_located_schema_problem(tmp_path):
    with pytest.raises(PluginConfigUnsupported, match="引用无法解析"):
        build_config_schema(
            {"$schema": DIALECT, "properties": {"a": {"$ref": "nope.json"}}},
            tmp_path,
            plugin="demo",
        )


def test_schema_file_that_is_not_json_is_reported_as_an_error_state(tmp_path):
    store = store_with(tmp_path, **{CONFIG_SCHEMA_RELATIVE: "{not json"})
    state = asyncio.run(service_for(store, FakeChannel()).read("s1", "demo"))
    assert state.state == "error" and state.reason


def test_unsupported_declaration_surfaces_as_an_error_state(tmp_path):
    store = store_with(
        tmp_path,
        **{CONFIG_SCHEMA_RELATIVE: json.dumps({"type": "array", "items": {"writeOnly": True}})},
    )
    state = asyncio.run(service_for(store, FakeChannel()).read("s1", "demo"))
    assert state.state == "error" and "writeOnly" in (state.reason or "")


# ------------------------------------------------------------ 秘密


def test_write_only_values_are_never_echoed(tmp_path):
    schema = build_config_schema(LOGIN_SCHEMA, tmp_path, plugin="demo")
    stored = {
        "login": {"mode": "password", "username": "alice", "password": "p@ss"},
        "scopes": ["a"],
        "secret_box": {"token": "keep-me-out"},
    }
    masked, filled = mask_secrets(schema, stored)

    assert masked["login"] == {"mode": "password", "username": "alice"}
    assert masked["scopes"] == ["a"]
    assert filled == ["/login/password"]
    # 非 writeOnly 的同名键不受影响
    assert masked["secret_box"] == {"token": "keep-me-out"}


def test_write_only_in_all_branches_is_masked_conservatively(tmp_path):
    document = {
        "$schema": DIALECT,
        "oneOf": [
            {"properties": {"secret": {"type": "string", "writeOnly": True}}},
            {"properties": {"secret": {"type": "string"}}},
        ],
    }
    schema = build_config_schema(document, tmp_path, plugin="demo")
    masked, filled = mask_secrets(schema, {"secret": "either-way"})
    assert masked == {}
    assert filled == ["/secret"]


def test_write_only_inside_arrays_is_masked(tmp_path):
    document = {
        "$schema": DIALECT,
        "type": "object",
        "properties": {
            "accounts": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "name": {"type": "string"},
                        "token": {"type": "string", "writeOnly": True},
                    },
                },
            }
        },
    }
    schema = build_config_schema(document, tmp_path, plugin="demo")
    masked, filled = mask_secrets(
        schema, {"accounts": [{"name": "a", "token": "t1"}, {"name": "b", "token": "t2"}]}
    )
    assert masked == {"accounts": [{"name": "a"}, {"name": "b"}]}
    assert filled == ["/accounts/0/token", "/accounts/1/token"]


def test_validation_errors_never_echo_submitted_values(tmp_path):
    schema = build_config_schema(LOGIN_SCHEMA, tmp_path, plugin="demo")
    sentinel = "sup3r-s3cret-value"
    errors = validation_errors(schema, {"login": {"mode": sentinel, "token": sentinel}})
    assert errors
    assert sentinel not in json.dumps(errors, ensure_ascii=False)
    assert any(item["path"] == "/login/mode" for item in errors)


def test_required_errors_point_at_the_missing_fields(tmp_path):
    schema = build_config_schema(LOGIN_SCHEMA, tmp_path, plugin="demo")
    errors = validation_errors(schema, {})
    assert {"path": "/login", "message": "缺少必填项"} in errors


def test_required_errors_do_not_mark_present_fields(tmp_path):
    schema = build_config_schema({"required": ["name", "token"]}, tmp_path, plugin="demo")
    assert validation_errors(schema, {"name": "alice"}) == [{"path": "/token", "message": "缺少必填项"}]


def test_recursive_schema_is_rejected_before_reading_user_home(tmp_path):
    with pytest.raises(PluginConfigUnsupported, match="递归"):
        build_config_schema({"type": "object", "properties": {"child": {"$ref": "#"}}}, tmp_path, plugin="demo")


def test_nested_file_refs_are_bundled_relative_to_their_own_file(tmp_path):
    directory = tmp_path / "cn.com.bladeai.agent" / "nested"
    directory.mkdir(parents=True)
    (directory / "login.json").write_text(json.dumps({"type": "object", "properties": {"token": {"$ref": "token.json", "writeOnly": True}}}))
    (directory / "token.json").write_text(json.dumps({"type": "string", "minLength": 1}))
    schema = build_config_schema({"type": "object", "properties": {"login": {"$ref": "nested/login.json"}}}, tmp_path, plugin="demo")
    assert "$ref" not in json.dumps(schema.declared)
    assert mask_secrets(schema, {"login": {"token": "secret"}}) == ({"login": {}}, ["/login/token"])


@pytest.mark.asyncio
async def test_first_save_revision_cannot_overwrite_another_first_save(tmp_path):
    store = store_with(tmp_path, **schema_of())
    service = service_for(store, FakeChannel(), lock_root=tmp_path / "locks")
    first = await service.read("s1", "demo")
    second = await service.read("s2", "demo")
    await service.update("s1", "demo", expected_revision=first.revision, set_values=[{"path": "/login/token", "value": "first"}], remove=[])
    with pytest.raises(PluginConfigConflict):
        await service.update("s2", "demo", expected_revision=second.revision, set_values=[{"path": "/login/token", "value": "second"}], remove=[])


def test_optional_only_schema_still_requires_initial_file_publication(tmp_path):
    store = store_with(tmp_path, **schema_of(document={"type": "object"}))
    service = service_for(store, FakeChannel())
    assert asyncio.run(service.read("s1", "demo")).state == "required"
    assert asyncio.run(service.update("s1", "demo", expected_revision=None, set_values=[], remove=[])).state == "configured"


# ------------------------------------------------------------ 读写


def test_round_trip_preserves_types_and_partial_updates_keep_secrets(tmp_path):
    store = store_with(tmp_path, **schema_of())
    channel = FakeChannel()
    service = service_for(store, channel)

    saved = asyncio.run(
        service.update(
            "s1",
            "demo",
            expected_revision=None,
            set_values=[
                {"path": "/login/username", "value": "alice"},
                {"path": "/login/password", "value": "p@ss"},
                {"path": "/remember", "value": True},
                {"path": "/limits/rpm", "value": 30},
                {"path": "/scopes", "value": ["read", "write"]},
            ],
            remove=[],
        )
    )
    assert saved.state == "configured"
    assert saved.values == {
        "login": {"username": "alice"},
        "remember": True,
        "limits": {"rpm": 30},
        "scopes": ["read", "write"],
    }
    assert saved.write_only == ["/login/password"]
    assert saved.revision is not None

    on_disk = json.loads(channel.files[user_config_path("demo")])
    assert on_disk["login"]["password"] == "p@ss"
    assert on_disk["limits"]["rpm"] == 30 and isinstance(on_disk["limits"]["rpm"], int)

    # 只改用户名:未提交的密码继续保留
    updated = asyncio.run(
        service.update(
            "s1",
            "demo",
            expected_revision=saved.revision,
            set_values=[{"path": "/login/username", "value": "bob"}],
            remove=[],
        )
    )
    assert json.loads(channel.files[user_config_path("demo")])["login"]["password"] == "p@ss"
    assert updated.values["login"] == {"username": "bob"}
    assert updated.write_only == ["/login/password"]
    assert updated.revision != saved.revision


def test_removing_a_branch_drops_the_previous_mode_fields(tmp_path):
    store = store_with(tmp_path, **schema_of())
    channel = FakeChannel()
    service = service_for(store, channel)

    asyncio.run(
        service.update(
            "s1",
            "demo",
            expected_revision=None,
            set_values=[
                {"path": "/login/username", "value": "alice"},
                {"path": "/login/password", "value": "p@ss"},
            ],
            remove=[],
        )
    )
    token_state = asyncio.run(
        service.update(
            "s1",
            "demo",
            expected_revision=asyncio.run(service.read("s1", "demo")).revision,
            set_values=[
                {"path": "/login/mode", "value": "token"},
                {"path": "/login/token", "value": "t-123"},
            ],
            remove=["/login/username", "/login/password"],
        )
    )
    stored = json.loads(channel.files[user_config_path("demo")])
    assert stored["login"] == {"mode": "token", "token": "t-123"}
    assert token_state.state == "configured"
    assert token_state.write_only == ["/login/token"]


def test_null_is_a_value_and_not_a_delete(tmp_path):
    store = store_with(tmp_path, **schema_of())
    channel = FakeChannel()
    service = service_for(store, channel)

    state = asyncio.run(
        service.update(
            "s1",
            "demo",
            expected_revision=None,
            set_values=[
                {"path": "/login/token", "value": "t-1"},
                {"path": "/note", "value": None},
            ],
            remove=[],
        )
    )
    stored = json.loads(channel.files[user_config_path("demo")])
    assert "note" in stored and stored["note"] is None
    assert state.state == "configured"


def test_invalid_submission_does_not_touch_the_stored_file(tmp_path):
    store = store_with(tmp_path, **schema_of())
    channel = FakeChannel()
    service = service_for(store, channel)
    asyncio.run(
        service.update(
            "s1",
            "demo",
            expected_revision=None,
            set_values=[{"path": "/login/token", "value": "t-1"}],
            remove=[],
        )
    )
    before = channel.files[user_config_path("demo")]

    with pytest.raises(PluginConfigInvalid) as failure:
        asyncio.run(
            service.update(
                "s1",
                "demo",
                expected_revision=asyncio.run(service.read("s1", "demo")).revision,
                set_values=[{"path": "/login/mode", "value": "nope"}],
                remove=[],
            )
        )
    assert failure.value.errors
    assert channel.files[user_config_path("demo")] == before
    assert channel.writes == [user_config_path("demo")]


def test_write_failure_keeps_the_previous_file_and_reports_failure(tmp_path):
    store = store_with(tmp_path, **schema_of())
    channel = FakeChannel()
    service = service_for(store, channel)
    asyncio.run(
        service.update(
            "s1",
            "demo",
            expected_revision=None,
            set_values=[{"path": "/login/token", "value": "t-1"}],
            remove=[],
        )
    )
    before = channel.files[user_config_path("demo")]
    channel.fail_write = True

    with pytest.raises(PluginConfigChannelError):
        asyncio.run(
            service.update(
                "s1",
                "demo",
                expected_revision=asyncio.run(service.read("s1", "demo")).revision,
                set_values=[{"path": "/login/token", "value": "t-2"}],
                remove=[],
            )
        )
    assert channel.files[user_config_path("demo")] == before


def test_stale_revision_is_refused_with_the_current_one(tmp_path):
    store = store_with(tmp_path, **schema_of())
    channel = FakeChannel()
    service = service_for(store, channel, lock_root=tmp_path / "locks")

    first = asyncio.run(
        service.update(
            "s1",
            "demo",
            expected_revision=None,
            set_values=[{"path": "/login/token", "value": "t-1"}],
            remove=[],
        )
    )
    second = asyncio.run(
        service.update(
            "s1",
            "demo",
            expected_revision=first.revision,
            set_values=[{"path": "/login/username", "value": "alice"}],
            remove=[],
        )
    )
    with pytest.raises(PluginConfigConflict) as failure:
        asyncio.run(
            service.update(
                "s1",
                "demo",
                expected_revision=first.revision,
                set_values=[{"path": "/login/username", "value": "carol"}],
                remove=[],
            )
        )
    assert failure.value.revision == second.revision
    assert json.loads(channel.files[user_config_path("demo")])["login"]["username"] == "alice"


@pytest.mark.asyncio
async def test_concurrent_publishers_cannot_both_win_the_same_revision(tmp_path):
    store = store_with(tmp_path, **schema_of())
    channel = FakeChannel()
    lock_root = tmp_path / "locks"
    first = service_for(store, channel, lock_root=lock_root)
    second = service_for(store, channel, lock_root=lock_root)

    start = asyncio.Event()
    seeded = asyncio.Event()
    seeded_revision: list[str | None] = []

    initial = await first.update(
        "s1",
        "demo",
        expected_revision=None,
        set_values=[{"path": "/login/token", "value": "seed"}],
        remove=[],
    )
    revision = initial.revision

    async def publish(service: PluginConfigService, value: str):
        await start.wait()
        try:
            return await service.update(
                "s1",
                "demo",
                expected_revision=revision,
                set_values=[{"path": "/login/token", "value": value}],
                remove=[],
            )
        except PluginConfigConflict as exc:
            return exc

    tasks = [asyncio.create_task(publish(first, "a")), asyncio.create_task(publish(second, "b"))]
    start.set()
    results = await asyncio.gather(*tasks)
    del seeded, seeded_revision
    winners = [item for item in results if not isinstance(item, PluginConfigConflict)]
    # 没有用户级互斥时两个写入者都会读到同一个 revision 并各自覆盖对方;
    # 有锁时读-比较-写在锁内完成,只有一个能过 CAS。
    assert len(winners) == 1
    assert json.loads(channel.files[user_config_path("demo")])["login"]["token"] in {"a", "b"}


def test_two_sessions_of_one_user_share_exactly_one_file(tmp_path):
    store = store_with(tmp_path, **schema_of())
    channel = FakeChannel()
    service = service_for(store, channel)

    asyncio.run(
        service.update(
            "s1",
            "demo",
            expected_revision=None,
            set_values=[{"path": "/login/token", "value": "shared"}],
            remove=[],
        )
    )
    other = asyncio.run(service.read("s2", "demo"))
    assert other.state == "configured"
    assert len(channel.files) == 1
    assert json.loads(channel.files[user_config_path("demo")])["login"]["token"] == "shared"


def test_two_users_never_see_each_others_configuration(tmp_path):
    store = store_with(tmp_path, **schema_of())
    alice, bob = FakeChannel(), FakeChannel()
    asyncio.run(
        service_for(store, alice).update(
            "s1",
            "demo",
            expected_revision=None,
            set_values=[{"path": "/login/token", "value": "alice-token"}],
            remove=[],
        )
    )
    bobs = asyncio.run(service_for(store, bob).read("s1", "demo"))
    assert alice.files and not bob.files
    assert bobs.state == "required"


def test_stored_file_that_is_not_a_json_object_is_reported(tmp_path):
    store = store_with(tmp_path, **schema_of())
    channel = FakeChannel({user_config_path("demo"): b'"just a string"'})
    with pytest.raises(PluginConfigInvalid) as failure:
        asyncio.run(service_for(store, channel).read("s1", "demo"))
    assert "JSON object" in failure.value.errors[0]["message"]

    broken = FakeChannel({user_config_path("demo"): b"{oops"})
    with pytest.raises(PluginConfigInvalid) as failure:
        asyncio.run(service_for(store, broken).read("s1", "demo"))
    assert "不是合法 JSON" in failure.value.errors[0]["message"]


def test_invalid_names_are_refused_before_any_file_access(tmp_path):
    store = store_with(tmp_path, **schema_of())
    channel = FakeChannel()
    service = service_for(store, channel)
    for name in ("../escape", "a/b", "", ".hidden"):
        with pytest.raises(PackageError):
            asyncio.run(service.read("s1", name))


# ------------------------------------------------------------ 文件通道


class FakeRuntime:
    """Records the container-absolute paths a sandbox runtime would be asked for."""

    def __init__(self, files: dict[str, str] | None = None, *, mv_exit: int = 0) -> None:
        self.files = dict(files or {})
        self.commands: list[str] = []
        self.mv_exit = mv_exit

    async def read_file_bytes(self, path: str, *, max_bytes: int | None = None) -> bytes:
        if path not in self.files:
            raise FileNotFoundError(path)
        return self.files[path].encode("utf-8")

    async def write_file(self, path: str, content: str):
        self.files[path] = content

    async def run_command(self, command: str, *, cwd: str = ".", timeout: float = 120):
        from types import SimpleNamespace

        self.commands.append(command)
        if command.startswith("mv "):
            source, target = command.split(" -- ", 1)[1].split(" ")
            if self.mv_exit == 0:
                self.files[target] = self.files.pop(source)
            return SimpleNamespace(exit_code=self.mv_exit, output="", timed_out=False)
        for source in command.split(" -- ")[1].split(" "):
            self.files.pop(source, None)
        return SimpleNamespace(exit_code=0, output="", timed_out=False)


def test_channel_publishes_through_a_temporary_file_then_rename():
    runtime = FakeRuntime()
    channel = SandboxUserHomeChannel(runtime)
    asyncio.run(channel.write_atomic(user_config_path("demo"), b'{"a": 1}'))

    assert runtime.files[user_config_path("demo")] == '{"a": 1}'
    assert len(runtime.commands) == 1
    assert runtime.commands[0].startswith("mv -f -- /root/.plugin/demo/.config.json.")
    assert runtime.commands[0].endswith(f"{user_config_path('demo')}")


def test_channel_reports_missing_file_as_none():
    assert asyncio.run(SandboxUserHomeChannel(FakeRuntime()).read_bytes("/root/none")) is None


def test_channel_removes_the_temporary_file_when_publish_fails():
    runtime = FakeRuntime(mv_exit=1)
    channel = SandboxUserHomeChannel(runtime)
    with pytest.raises(PluginConfigChannelError):
        asyncio.run(channel.write_atomic(user_config_path("demo"), b"{}"))
    assert not runtime.files
    assert len(runtime.commands) == 2 and runtime.commands[1].startswith("rm -f -- ")


# ------------------------------------------------------------ REST


def _rest_harness(tmp_path, index, store, channel, *, channel_available: bool = True):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock
    from blade_agent.core.runtime.types import ToolResult
    from blade_agent.host.resources.runtime import ResourceRuntime
    from blade_agent.server.auth import AuthenticatedUser
    from blade_agent.server.routes import resources as routes

    runtime = ResourceRuntime(
        runtime_state_dir=lambda sid: store.root,
        runtime_state_display_path=lambda sid: str(store.root),
        resource_meta_dir=lambda sid: store.meta_root,
        resource_cache_dir=lambda sid: store.cache_root,
        execution_runtime=None,
        token_for=lambda sid: asyncio.sleep(0, result="token"),
        env_for=lambda sid: {},
        spawn_fork=lambda request: asyncio.sleep(0, result=ToolResult(output="")),
        plugin_config_channel=lambda sid: channel if channel_available else None,
        plugin_config_lock_root=lambda sid: tmp_path / "rest-locks",
    )
    del index
    engine = SimpleNamespace(resources=runtime)
    routes.get_engine = lambda: engine
    _ = AsyncMock
    auth = AuthenticatedUser(user_id="ba-user", username="user", avatar_url=None, token="bearer")
    return routes, auth


@pytest.mark.asyncio
async def test_rest_config_round_trip_never_echoes_secrets(tmp_path, monkeypatch):
    from fastapi import HTTPException

    store = store_with(tmp_path, **schema_of())
    channel = FakeChannel()
    routes_obj, auth = _rest_harness(tmp_path, None, store, channel)
    monkeypatch.setattr(routes_obj, "_get_owned_session", lambda engine, sid, uid: None)

    empty = await routes_obj.get_session_plugin_config("s1", "demo", auth)
    assert empty["config"]["state"] == "required" and empty["config"]["schema"]

    secret = "sup3r-s3cret-value"
    saved = await routes_obj.update_session_plugin_config(
        "s1",
        "demo",
        routes_obj.PluginConfigUpdateRequest(
            expected_revision=None,
            set=[
                routes_obj.PluginConfigSetOperation(path="/login/username", value="alice"),
                routes_obj.PluginConfigSetOperation(path="/login/password", value=secret),
            ],
        ),
        auth,
    )
    assert saved["config"]["state"] == "configured"
    assert saved["config"]["write_only"] == ["/login/password"]
    assert secret not in json.dumps(saved, ensure_ascii=False)
    assert json.loads(channel.files[user_config_path("demo")])["login"]["password"] == secret

    stale = saved["config"]["revision"]
    await routes_obj.update_session_plugin_config(
        "s1",
        "demo",
        routes_obj.PluginConfigUpdateRequest(
            expected_revision=stale, set=[routes_obj.PluginConfigSetOperation(path="/login/username", value="bob")]
        ),
        auth,
    )
    with pytest.raises(HTTPException) as conflict:
        await routes_obj.update_session_plugin_config(
            "s1",
            "demo",
            routes_obj.PluginConfigUpdateRequest(
                expected_revision=stale,
                set=[routes_obj.PluginConfigSetOperation(path="/login/username", value="carol")],
            ),
            auth,
        )
    assert conflict.value.status_code == 409
    assert conflict.value.detail["revision"] and secret not in json.dumps(conflict.value.detail)


@pytest.mark.asyncio
async def test_rest_reports_invalid_input_and_missing_plugins(tmp_path, monkeypatch):
    from fastapi import HTTPException

    store = store_with(tmp_path, **schema_of())
    channel = FakeChannel()
    routes_obj, auth = _rest_harness(tmp_path, None, store, channel)
    monkeypatch.setattr(routes_obj, "_get_owned_session", lambda engine, sid, uid: None)

    secret = "sup3r-s3cret-value"
    with pytest.raises(HTTPException) as invalid:
        await routes_obj.update_session_plugin_config(
            "s1",
            "demo",
            routes_obj.PluginConfigUpdateRequest(
                set=[
                    routes_obj.PluginConfigSetOperation(path="/login/mode", value=secret),
                ]
            ),
            auth,
        )
    assert invalid.value.status_code == 422
    assert secret not in json.dumps(invalid.value.detail, ensure_ascii=False)
    assert not channel.files

    unprepared = ResourceStore(tmp_path / "state2", tmp_path / "cache2", meta_root=tmp_path / "meta2")
    routes_obj2, auth2 = _rest_harness(tmp_path, None, unprepared, FakeChannel())
    monkeypatch.setattr(routes_obj2, "_get_owned_session", lambda engine, sid, uid: None)
    with pytest.raises(HTTPException) as missing:
        await routes_obj2.get_session_plugin_config("s1", "demo", auth2)
    assert missing.value.status_code == 404

    routes_obj3, auth3 = _rest_harness(tmp_path, None, store, FakeChannel(), channel_available=False)
    monkeypatch.setattr(routes_obj3, "_get_owned_session", lambda engine, sid, uid: None)
    with pytest.raises(HTTPException) as unavailable:
        await routes_obj3.get_session_plugin_config("s1", "demo", auth3)
    assert unavailable.value.status_code == 503


def test_required_is_not_the_same_as_non_empty(tmp_path):
    document = {
        "$schema": DIALECT,
        "type": "object",
        "required": ["token"],
        "properties": {"token": {"type": "string", "minLength": 1}},
    }
    store = store_with(tmp_path, **schema_of(document=document))
    service = service_for(store, FakeChannel())

    missing = validation_errors(
        build_config_schema(document, tmp_path, plugin="demo"), {}
    )
    blank = validation_errors(
        build_config_schema(document, tmp_path, plugin="demo"), {"token": ""}
    )
    assert {"path": "/token", "message": "缺少必填项"} in missing
    assert {"path": "/token", "message": "不能短于 1 个字符"} in blank
    assert asyncio.run(service.read("s1", "demo")).state == "required"


def test_declared_defaults_do_not_count_as_configured(tmp_path):
    document = {
        "$schema": DIALECT,
        "type": "object",
        "required": ["token"],
        "properties": {
            "token": {"type": "string", "writeOnly": True, "default": "from-schema"},
        },
    }
    store = store_with(tmp_path, **schema_of(document=document))
    state = asyncio.run(service_for(store, FakeChannel()).read("s1", "demo"))
    assert state.state == "required"
    assert state.values == {} and state.write_only == []


def test_removing_a_secret_clears_its_filled_marker(tmp_path):
    document = {
        "$schema": DIALECT,
        "type": "object",
        "properties": {"token": {"type": "string", "writeOnly": True}},
    }
    store = store_with(tmp_path, **schema_of(document=document))
    channel = FakeChannel()
    service = service_for(store, channel)

    saved = asyncio.run(
        service.update(
            "s1",
            "demo",
            expected_revision=None,
            set_values=[{"path": "/token", "value": "t-1"}],
            remove=[],
        )
    )
    assert saved.write_only == ["/token"]
    cleared = asyncio.run(
        service.update(
            "s1", "demo", expected_revision=saved.revision, set_values=[], remove=["/token"]
        )
    )
    assert cleared.write_only == []
    assert json.loads(channel.files[user_config_path("demo")]) == {}


def test_sessions_with_different_package_versions_validate_their_own_declaration(tmp_path):
    stores = {
        "s1": store_with(
            tmp_path / "v1",
            **schema_of(
                document={
                    "$schema": DIALECT,
                    "type": "object",
                    "required": ["token"],
                    "properties": {"token": {"type": "string", "writeOnly": True}},
                }
            ),
        ),
        "s2": store_with(
            tmp_path / "v2",
            **schema_of(
                document={
                    "$schema": DIALECT,
                    "type": "object",
                    "required": ["username", "password"],
                    "properties": {
                        "username": {"type": "string"},
                        "password": {"type": "string", "writeOnly": True},
                    },
                }
            ),
        ),
    }
    channel = FakeChannel()
    service = PluginConfigService(
        store_for=lambda session_id: stores[session_id],
        channel_for=lambda session_id: channel,
        lock_root_for=lambda session_id: None,
    )
    asyncio.run(
        service.update(
            "s1",
            "demo",
            expected_revision=None,
            set_values=[{"path": "/token", "value": "t-1"}],
            remove=[],
        )
    )
    before = dict(channel.files)

    older = asyncio.run(service.read("s2", "demo"))
    assert older.state == "required"
    # 声明不匹配时只给结论，不按版本偷偷重写或另存一份账号。
    assert channel.files == before

    newer = asyncio.run(service.read("s1", "demo"))
    assert newer.state == "configured"


def test_array_items_are_addressable_without_resending_the_whole_array(tmp_path):
    """含密钥的列表只能按项改：整体替换会把没回显的秘密静默丢掉。"""
    document = {
        "$schema": DIALECT,
        "type": "object",
        "properties": {
            "accounts": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "name": {"type": "string"},
                        "token": {"type": "string", "writeOnly": True},
                    },
                },
            }
        },
    }
    store = store_with(tmp_path, **schema_of(document=document))
    channel = FakeChannel(
        {
            user_config_path("demo"): json.dumps(
                {"accounts": [{"name": "a", "token": "t-a"}, {"name": "b", "token": "t-b"}]}
            ).encode()
        }
    )
    service = service_for(store, channel)

    state = asyncio.run(service.read("s1", "demo"))
    assert state.values == {"accounts": [{"name": "a"}, {"name": "b"}]}
    assert state.write_only == ["/accounts/0/token", "/accounts/1/token"]

    # 只改第一项的可见字段：第二个名字动了，两个秘密都还在
    saved = asyncio.run(
        service.update(
            "s1",
            "demo",
            expected_revision=state.revision,
            set_values=[{"path": "/accounts/0/name", "value": "renamed"}],
            remove=[],
        )
    )
    assert saved.values == {"accounts": [{"name": "renamed"}, {"name": "b"}]}
    assert json.loads(channel.files[user_config_path("demo")])["accounts"] == [
        {"name": "renamed", "token": "t-a"},
        {"name": "b", "token": "t-b"},
    ]

    # The form appends leaf operations, not a whole item containing masked secrets.
    saved = asyncio.run(service.update(
        "s1", "demo", expected_revision=saved.revision,
        set_values=[{"path": "/accounts/2/name", "value": "c"}, {"path": "/accounts/2/token", "value": "t-c"}],
        remove=["/accounts/2"],
    ))
    assert len(saved.values["accounts"]) == 2

    # 追加一项：下标等于长度即追加
    appended = asyncio.run(
        service.update(
            "s1",
            "demo",
            expected_revision=saved.revision,
            set_values=[{"path": "/accounts/2", "value": {"name": "c", "token": "t-c"}}],
            remove=[],
        )
    )
    assert len(appended.values["accounts"]) == 3
    assert json.loads(channel.files[user_config_path("demo")])["accounts"][2] == {
        "name": "c",
        "token": "t-c",
    }

    # 删除一项：真正的下标删除，剩余项的密钥不受影响
    removed = asyncio.run(
        service.update(
            "s1",
            "demo",
            expected_revision=appended.revision,
            set_values=[],
            remove=["/accounts/1"],
        )
    )
    assert removed.values == {"accounts": [{"name": "renamed"}, {"name": "c"}]}
    assert json.loads(channel.files[user_config_path("demo")])["accounts"] == [
        {"name": "renamed", "token": "t-a"},
        {"name": "c", "token": "t-c"},
    ]


def test_array_paths_report_located_errors_instead_of_writing(tmp_path):
    document = {
        "$schema": DIALECT,
        "type": "object",
        "properties": {"items": {"type": "array", "items": {"type": "object"}}},
    }
    store = store_with(tmp_path, **schema_of(document=document))
    channel = FakeChannel({user_config_path("demo"): json.dumps({"items": []}).encode()})
    service = service_for(store, channel)

    # 下标等于长度是合法的追加，越界与非法下标才报错
    for path, message in (
        ("/items/5", "列表下标超出范围"),
        ("/items/first", "列表字段路径必须是下标"),
        ("/items/1/x", "列表下标超出范围"),
    ):
        with pytest.raises(PluginConfigInvalid) as failure:
            asyncio.run(
                service.update(
                    "s1",
                    "demo",
                    expected_revision=asyncio.run(service.read("s1", "demo")).revision,
                    set_values=[{"path": path, "value": 1}],
                    remove=[],
                )
            )
        assert message in json.dumps(failure.value.errors, ensure_ascii=False)
    assert json.loads(channel.files[user_config_path("demo")]) == {"items": []}


def test_setting_through_a_scalar_is_refused(tmp_path):
    store = store_with(tmp_path, **schema_of())
    channel = FakeChannel({user_config_path("demo"): b'{"note": "text"}'})
    with pytest.raises(PluginConfigInvalid) as failure:
        asyncio.run(
            service_for(store, channel).update(
                "s1",
                "demo",
                expected_revision=asyncio.run(service_for(store, channel).read("s1", "demo")).revision,
                set_values=[{"path": "/note/inner", "value": 1}],
                remove=[],
            )
        )
    assert "字段路径与现有结构冲突" in json.dumps(failure.value.errors, ensure_ascii=False)
