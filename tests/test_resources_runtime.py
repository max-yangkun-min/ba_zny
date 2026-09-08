"""插件 / 工作流 / Hook 运行时:store 投影、账号对账、hook 执行器、WorkflowRun 终态。

设计文档:blade_hub/docs/插件工作流Hook重写设计.md §3。
"""

from __future__ import annotations

import asyncio
import errno
import io
import json
import zipfile
from pathlib import Path
from types import SimpleNamespace

import pytest

from blade_agent.core.hooks import HookContext, HookEntry, HookRunner
from blade_agent.core.protocols.execution import ExecuteResult
from blade_agent.core.runtime.types import ToolResult
from blade_agent.host.resources.fetch import PackageError, extract_package
from blade_agent.host.resources.hooks import SandboxHookExecutor, bounded_payload, discover_hook_files
from blade_agent.host.resources.hub import HubError, InstalledItem
from blade_agent.host.resources.runtime import ResourceRuntime
from blade_agent.host.resources.store import ResourceStore
from blade_agent.host.resources.sync import AccountSync
from blade_agent.host.resources.workflow import (
    HARNESS_SOURCE,
    WorkflowRun,
    discover_workflows,
    parse_workflow_log_line,
)


def test_parse_workflow_log_line_classifies_step_kinds():
    """与 bh flow.py::_emit 的 wf.log 词表锁步:步骤行按后缀分 kind,其余归 log,
    非 [workflow] 前缀不上报。词表若漂移最坏退化成 log(不抛)。"""
    # agent:带 (子智能体) 后缀
    assert parse_workflow_log_line("[workflow] 步骤 s1:随便生成一个数(子智能体)") == {
        "event": "step",
        "step_id": "s1",
        "desc": "随便生成一个数",
        "kind": "agent",
    }
    # command / 旧词表 agent:无后缀,退化为 step
    assert parse_workflow_log_line("[workflow] 步骤 s1:随便生成一个数") == {
        "event": "step",
        "step_id": "s1",
        "desc": "随便生成一个数",
        "kind": "step",
    }
    # choice
    assert parse_workflow_log_line("[workflow] 步骤 s2:判断大小(条件判断)") == {
        "event": "step",
        "step_id": "s2",
        "desc": "判断大小",
        "kind": "choice",
    }
    # parallel
    assert parse_workflow_log_line("[workflow] 步骤 p1:两路出诗(并行 2 分支)") == {
        "event": "step",
        "step_id": "p1",
        "desc": "两路出诗",
        "kind": "parallel",
    }
    # sh 输出 / 失败提示 → log
    assert parse_workflow_log_line("[workflow]   └ 输出: 42") == {"event": "log", "text": "  └ 输出: 42"}
    assert parse_workflow_log_line("[workflow] 失败: sh 步骤失败") == {"event": "log", "text": "失败: sh 步骤失败"}
    # 用户程序自己的输出:不上报
    assert parse_workflow_log_line("hello from my agent") is None
    assert parse_workflow_log_line("") is None


def _zip(files: dict[str, str]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for p, c in files.items():
            zf.writestr(p, c)
    return buf.getvalue()


PLUGIN = {
    "plugin.json": json.dumps({"$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", "name": "demo"}),
    "skills/greet/SKILL.md": "---\nname: greet\n---\nhi",
    "mcp.json": json.dumps({"$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json", "mcpServers": {"time": {"type": "stdio", "command": "uvx", "args": ["mcp-server-time"]}}}),
}
HOOK = {"hook.json": json.dumps({"name": "guard", "hooks": {"PreToolUse": [{"matcher": "Bash", "hooks": [{"command": "exit 2"}]}]}})}
WORKFLOW = {"workflow.json": json.dumps({"name": "flow", "display_name": "演示"}), "main.py": "print('x')"}


@pytest.fixture
def store(tmp_path: Path) -> ResourceStore:
    return ResourceStore(tmp_path / "runtime", tmp_path / "cache")


# ------------------------------------------------------------ fetch / store


def test_extract_rejects_traversal_and_symlink(tmp_path: Path):
    with pytest.raises(PackageError, match="非法路径"):
        extract_package(_zip({"../x.md": ""}), tmp_path / "a")
    assert not (tmp_path / "a").exists()
    with pytest.raises(PackageError, match="不是合法 zip"):
        extract_package(b"nope", tmp_path / "b")


def test_extract_normalizes_corrupt_member_to_package_error(tmp_path: Path):
    # 中央目录合法但成员 CRC 被改:裸 BadZipFile 会杀死对账任务,必须归成 PackageError
    raw = bytearray(_zip({"plugin.json": "0123456789abcdef"}))
    idx = raw.find(b"0123456789abcdef")
    raw[idx : idx + 4] = b"XXXX"
    with pytest.raises(PackageError, match="损坏"):
        extract_package(bytes(raw), tmp_path / "c")
    assert not (tmp_path / "c").exists()


def test_read_manifest_bytes_refuses_symlinks_and_caps(tmp_path: Path):
    from blade_agent.host.resources.fetch import read_manifest_bytes

    good = tmp_path / "ok.json"
    good.write_text('{"a":1}')
    assert read_manifest_bytes(good, 1024) == b'{"a":1}'
    # 符号链接(哪怕指向普通文件)一律拒:沙盒换成 /dev/zero 软链就是这条路
    link = tmp_path / "link.json"
    link.symlink_to(good)
    assert read_manifest_bytes(link, 1024) is None
    # 超限:读满 cap+1 判掉,不整个吞进内存
    big = tmp_path / "big.json"
    big.write_bytes(b"x" * 2048)
    assert read_manifest_bytes(big, 1024) is None
    assert read_manifest_bytes(tmp_path / "nope.json", 1024) is None


def test_read_manifest_bytes_preserves_infrastructure_errors(tmp_path: Path, monkeypatch):
    from blade_agent.host.resources import fetch

    monkeypatch.setattr(fetch.os, "open", lambda *args, **kwargs: (_ for _ in ()).throw(OSError(errno.EIO, "I/O error")))
    with pytest.raises(OSError, match="I/O error"):
        fetch.read_manifest_bytes(tmp_path / "manifest.json", 1024)


def test_read_flow_inputs_degrades_on_io_error(tmp_path: Path, monkeypatch):
    import blade_agent.host.resources.workflow as workflow_module

    monkeypatch.setattr(
        workflow_module,
        "read_manifest_bytes",
        lambda *args, **kwargs: (_ for _ in ()).throw(OSError(errno.EIO, "I/O error")),
    )
    assert workflow_module.read_flow_inputs(tmp_path) == []


def test_store_install_projects_plugin_skills_and_mcp(store: ResourceStore):
    pkg = store.cache_put("plugins", "demo", "d1", _zip(PLUGIN))
    item = store.install("plugins", "demo", "d1", pkg)
    assert item.source == "account" and (item.path / "plugin.json").is_file()
    ns = store.skill_root() / "demo"
    assert (ns / "greet" / "SKILL.md").is_file()
    assert (ns / "mcp-time" / "mcp.json").is_file() and (ns / "mcp-time" / "SKILL.md").is_file()
    assert json.loads((ns / "mcp-time" / "mcp.json").read_text())["command"] == "uvx"
    assert store._owner_path("demo").read_text() == "demo"  # 属主记录在 host-only meta 树
    # 重装换内容:整命名空间替换,旧 skill 消失
    pkg2 = store.cache_put("plugins", "demo", "d2", _zip({"plugin.json": json.dumps({"$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", "name": "demo"}), "skills/other/SKILL.md": "x"}))
    store.install("plugins", "demo", "d2", pkg2)
    assert not (ns / "greet").exists() and (ns / "other").is_dir()
    assert store.get("plugins", "demo").digest == "d2"
    # 卸载只删自己投影的命名空间
    (store.skill_root() / "manual").mkdir(parents=True)
    store.uninstall("plugins", "demo")
    assert not ns.exists() and (store.skill_root() / "manual").is_dir()
    assert store.get("plugins", "demo") is None


def test_plugin_manifest_schema_rejects_invalid_core_fields(store: ResourceStore):
    for manifest, message in (
        ({"name": "demo"}, "required property"),
        ({"$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json?compat=1.0.0", "name": "demo"}, "const"),
        ({"$schema": "https://agent-plugins.org/schemas/2.0.0/plugin.schema.json", "name": "demo"}, "const"),
        ({"$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", "name": "bad name"}, "does not match"),
    ):
        pkg = store.cache_put("plugins", "candidate", str(abs(hash(repr(manifest)))), _zip({"plugin.json": json.dumps(manifest)}))
        with pytest.raises(PackageError, match=message):
            store.install("plugins", "candidate", "d", pkg)


def test_plugin_manifest_name_must_match_hub_package(store: ResourceStore):
    pkg = store.cache_put("plugins", "foo", "name-mismatch", _zip({
        "plugin.json": json.dumps({"$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", "name": "bar"})
    }))
    with pytest.raises(PackageError, match="Hub 包名"):
        store.install("plugins", "foo", "d", pkg)


def test_plugin_valid_status_write_is_best_effort(store: ResourceStore, monkeypatch):
    pkg = store.cache_put("plugins", "demo", "status-write", _zip(PLUGIN))
    monkeypatch.setattr(store, "_set_plugin_status", lambda *args: (_ for _ in ()).throw(OSError("disk full")))
    item = store.install("plugins", "demo", "d", pkg)
    assert item.path.is_dir() and store.get("plugins", "demo") is not None


def test_plugin_missing_status_write_is_best_effort(store: ResourceStore, monkeypatch):
    pkg = store.cache_put("plugins", "demo", "missing-write", _zip(PLUGIN))
    store.install("plugins", "demo", "d", pkg)
    monkeypatch.setattr(store, "_set_plugin_status", lambda *args: (_ for _ in ()).throw(OSError("disk full")))
    store.uninstall("plugins", "demo")
    assert store.get("plugins", "demo") is None


def test_plugin_projection_can_be_toggled_without_uninstalling(store: ResourceStore):
    pkg = store.cache_put("plugins", "demo", "activation", _zip(PLUGIN))
    store.install("plugins", "demo", "d", pkg)
    assert (store.skill_root() / "demo").is_dir()
    store.unproject_plugin("demo")
    assert store.get("plugins", "demo") is not None
    assert not (store.skill_root() / "demo").exists()
    store.project_plugin("demo")
    assert (store.skill_root() / "demo" / "greet").is_dir()
    assert not (store.meta_root / "skills" / "demo.txn").exists()


@pytest.mark.asyncio
async def test_plugin_activation_is_session_scoped(tmp_path: Path):
    roots = {"s1": tmp_path / "s1", "s2": tmp_path / "s2"}
    runtime = ResourceRuntime(
        runtime_state_dir=lambda sid: roots[sid],
        runtime_state_display_path=lambda sid: roots[sid],
        execution_runtime=None,
        token_for=lambda sid: asyncio.sleep(0, result=None),
        env_for=lambda sid: {},
        spawn_fork=lambda request: asyncio.sleep(0, result=ToolResult(output="")),
    )
    for sid in roots:
        store = runtime.store_for(sid)
        pkg = store.cache_put("plugins", "demo", sid, _zip(PLUGIN))
        store.install("plugins", "demo", "d", pkg)
    runtime.store_for("s2").unproject_plugin("demo")
    await runtime.set_plugin_active("s1", "demo", False)
    assert (await runtime.list_plugins("s1"))[0]["active"] is False
    assert (await runtime.list_plugins("s2"))[0]["active"] is True
    assert (await runtime.list_plugins("s2"))[0]["projected"] is True


def test_plugin_status_is_host_only_and_records_missing(store: ResourceStore):
    store.set_plugin_status("gone", "missing", "插件消失")
    assert store.plugin_statuses() == [store.plugin_statuses()[0]]
    assert store.plugin_statuses()[0].status == "missing"
    assert not (store.root / "plugins" / "gone.status.json").exists()


def test_store_projects_stdio_and_streamable_http_servers(store: ResourceStore):
    pkg = store.cache_put(
        "plugins",
        "demo",
        "d1",
        _zip(
            {
                "plugin.json": json.dumps({"$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", "name": "demo"}),
                "mcp.json": json.dumps(
                    {
                        "$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
                        "mcpServers": {
                            "time": {"type": "stdio", "command": "uvx", "args": ["mcp-server-time"]},
                            "remote": {"type": "streamable-http", "url": "https://example.com/mcp"},
                        }
                    }
                ),
            }
        ),
    )
    store.install("plugins", "demo", "d1", pkg)
    ns = store.skill_root() / "demo"
    assert (ns / "mcp-time").is_dir()
    assert (ns / "mcp-remote").is_dir()
    assert json.loads((ns / "mcp-remote" / "mcp.json").read_text())["type"] == "streamable-http"


def test_store_does_not_project_streamable_http_with_plaintext_auth(store: ResourceStore):
    pkg = store.cache_put("plugins", "demo", "http", _zip({
        "plugin.json": json.dumps({"$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", "name": "demo"}),
        "mcp.json": json.dumps({"$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json", "mcpServers": {
            "remote": {"type": "streamable-http", "url": "https://example.com/mcp", "headers": {
                "X-Tenant": "public", "Authorization": "Bearer secret", "Cookie": "session=secret"
            }}
        }}),
    }))
    store.install("plugins", "demo", "http", pkg)
    assert not (store.skill_root() / "demo/mcp-remote").exists()


def test_store_skips_invalid_mcp_entries_but_keeps_valid_ones(store: ResourceStore):
    pkg = store.cache_put("plugins", "demo", "invalid", _zip({
        "plugin.json": json.dumps({"$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", "name": "demo"}),
        "mcp.json": json.dumps({"$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json", "mcpServers": {
            "good": {"type": "stdio", "command": "uvx"}, "bad": {"type": "unknown", "command": "x"}
        }}),
    }))
    store.install("plugins", "demo", "invalid", pkg)
    ns = store.skill_root() / "demo"
    assert (ns / "mcp-good").is_dir() and not (ns / "mcp-bad").exists()


def test_store_rejects_unsafe_hub_names_and_digests(store: ResourceStore):
    # name/digest 直接来自 Hub 响应:恶意/异常响应不能把缓存或安装目录带出根
    for bad_name in ("../escape", "/tmp/pkg", "a/b", ".hidden", ""):
        with pytest.raises(PackageError):
            store.cache_put("plugins", bad_name, "d1", _zip(PLUGIN))
        with pytest.raises(PackageError):
            store.dir("plugins", bad_name)
    with pytest.raises(PackageError):
        store.cache_put("plugins", "ok", "/tmp/pkg", _zip(PLUGIN))
    with pytest.raises(PackageError):
        store.cache_put("bogus-kind", "ok", "d1", _zip(PLUGIN))


def test_store_skips_malformed_mcp_args_env_and_survives(store: ResourceStore):
    # env/args 形状非法(合法 JSON 但类型不对)不能让安装中途抛异常——那会留下
    # marker 已写、投影残缺、digest 又命中导致下轮对账永久跳过的状态
    pkg = store.cache_put(
        "plugins",
        "demo",
        "d1",
        _zip(
            {
                "plugin.json": json.dumps({"$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", "name": "demo"}),
                "mcp.json": json.dumps(
                    {
                        "$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
                        "mcpServers": {
                            "good": {"type": "stdio", "command": "uvx"},
                            "badenv": {"type": "stdio", "command": "uvx", "env": ["not-a-map"]},
                            "badargs": {"type": "stdio", "command": "uvx", "args": {"not": "a-list"}},
                        }
                    }
                ),
            }
        ),
    )
    item = store.install("plugins", "demo", "d1", pkg)
    assert item.digest == "d1"
    ns = store.skill_root() / "demo"
    assert (ns / "mcp-good").is_dir()
    assert not (ns / "mcp-badenv").exists() and not (ns / "mcp-badargs").exists()


def test_discover_hook_files_skips_non_list_nested_hooks(store: ResourceStore):
    # {"hooks": {"PreToolUse": [{"hooks": 1}]}} 是合法 JSON,不能让 len() 炸掉整个会话
    bad = store.dir("hooks", "badshape")
    bad.mkdir(parents=True)
    (bad / "hook.json").write_text(json.dumps({"name": "badshape", "hooks": {"PreToolUse": [{"hooks": 1}]}}))
    assert discover_hook_files(store) == []


@pytest.mark.parametrize(
    "entry",
    [
        {"type": [], "command": "x"},  # type 非字符串 → HookRunner 构造时 frozenset 成员判断 TypeError
        {"command": 1},
        {"command": "x", "timeout": "60"},
        {"command": "x", "timeout": True},
        {"command": "x", "timeout": 0},  # wait_for 立刻超时 → 守卫 hook 拿默认 allow,deny 被静默解除
        {"command": "x", "timeout": -5},
        "not-a-dict",
    ],
)
def test_discover_hook_files_rejects_bad_leaf_fields(store: ResourceStore, entry):
    bad = store.dir("hooks", "badleaf")
    bad.mkdir(parents=True)
    (bad / "hook.json").write_text(
        json.dumps({"name": "badleaf", "hooks": {"Stop": [{"matcher": "", "hooks": [entry]}]}})
    )
    assert discover_hook_files(store) == []


@pytest.mark.parametrize("matcher", ["^(a+)+$", "(bash|read)", "a{1,99}", "a\\d+", "[abc]+", ".*.*.*.*.*.*Z"])
def test_discover_hook_files_rejects_dangerous_matchers(store: ResourceStore, matcher):
    # 外部 matcher 直接进 re.search 在事件循环上跑:分组/量词嵌套一律拒之门外
    bad = store.dir("hooks", "redos")
    bad.mkdir(parents=True)
    (bad / "hook.json").write_text(
        json.dumps({"name": "redos", "hooks": {"PreToolUse": [{"matcher": matcher, "hooks": [{"command": "x"}]}]}})
    )
    assert discover_hook_files(store) == []


def test_discover_hook_files_accepts_conservative_matchers(store: ResourceStore):
    ok = store.dir("hooks", "safem")
    ok.mkdir(parents=True)
    (ok / "hook.json").write_text(
        json.dumps({"name": "safem", "hooks": {"PreToolUse": [{"matcher": "Bash|mcp2cli:.*", "hooks": [{"command": "x"}]}]}})
    )
    assert len(discover_hook_files(store)) == 1


def test_store_refuses_to_project_over_manual_namespace(store: ResourceStore):
    # skills/<plugin>/ 已被用户手工内容占用(无属主标记)时,首次安装同名插件
    # 不能整命名空间替换把它连根抹掉——账号同步无权静默清除用户内容
    manual = store.skill_root() / "demo" / "my-skill"
    manual.mkdir(parents=True)
    (manual / "SKILL.md").write_text("手工上传的技能")
    pkg = store.cache_put("plugins", "demo", "d1", _zip(PLUGIN))
    with pytest.raises(PackageError, match="占用"):
        store.install("plugins", "demo", "d1", pkg)
    assert (manual / "SKILL.md").read_text() == "手工上传的技能"  # 原样保留


def test_store_cache_keeps_only_latest_digest(store: ResourceStore):
    store.cache_put("hooks", "guard", "a", _zip(HOOK))
    store.cache_put("hooks", "guard", "b", _zip(HOOK))
    assert store.cached("hooks", "guard", "a") is None and store.cached("hooks", "guard", "b") is not None


# ------------------------------------------------------------ sync


async def _token_tok(session_id: str) -> str | None:
    return "tok"


async def _token_none(session_id: str) -> str | None:
    return None


class FakeHub:
    def __init__(self, items: list[InstalledItem], packages: dict[tuple[str, str], bytes], *, fail: bool = False):
        self.items, self.packages, self.fail = items, packages, fail
        self.downloads: list[tuple[str, str]] = []

    async def installed(self):
        if self.fail:
            raise OSError("hub down")
        return list(self.items)

    async def download(self, kind: str, name: str) -> bytes:
        self.downloads.append((kind, name))
        return self.packages[(kind, name)]


@pytest.mark.asyncio
async def test_account_sync_reconciles_add_change_remove_and_keeps_manual(store: ResourceStore):
    hub = FakeHub(
        [InstalledItem("plugins", "demo", "d1", {}), InstalledItem("hooks", "guard", "h1", {})],
        {("plugins", "demo"): _zip(PLUGIN), ("hooks", "guard"): _zip(HOOK)},
    )
    changes: list[tuple[str, str, str]] = []

    async def on_change(sid, kind, name, action):
        changes.append((kind, name, action))

    sync = AccountSync(lambda sid: store, _token_tok, on_change=on_change, client_factory=lambda tok: hub)
    assert await sync.run_now("s1")
    assert {(i.kind, i.name) for i in store.list("plugins") + store.list("hooks")} == {("plugins", "demo"), ("hooks", "guard")}
    assert ("plugins", "demo", "installed-new") in changes
    # 手装的不动;digest 未变不重装;unstar 的删掉
    manual = store.dir("workflows", "mine")
    manual.mkdir(parents=True)
    (manual / "workflow.json").write_text("{}")
    hub.items = [InstalledItem("plugins", "demo", "d1", {})]
    hub.downloads.clear()
    assert await sync.run_now("s1")
    assert store.get("hooks", "guard") is None and store.get("workflows", "mine") is not None
    assert hub.downloads == []
    # digest 变了才重装
    hub.items = [InstalledItem("plugins", "demo", "d2", {})]
    hub.packages[("plugins", "demo")] = _zip(PLUGIN)
    assert await sync.run_now("s1")
    assert hub.downloads == [("plugins", "demo")] and store.get("plugins", "demo").digest == "d2"


@pytest.mark.asyncio
async def test_plugin_install_defaults_active_but_update_preserves_deactivation(tmp_path: Path):
    root = tmp_path / "s1"
    hub = FakeHub([], {})
    runtime = ResourceRuntime(
        runtime_state_dir=lambda sid: root,
        runtime_state_display_path=lambda sid: root,
        execution_runtime=None,
        token_for=_token_tok,
        env_for=lambda sid: {},
        spawn_fork=lambda request: asyncio.sleep(0, result=ToolResult(output="")),
    )
    runtime.sync._client_factory = lambda token: hub
    item = InstalledItem("plugins", "demo", "d1", {})
    hub.items = [item]
    hub.packages[("plugins", "demo")] = _zip(PLUGIN)
    assert await runtime.sync.run_now("s1")
    assert (root / "skills" / "demo").is_dir()
    await runtime.set_plugin_active("s1", "demo", False)
    assert not (root / "skills" / "demo").exists()
    hub.items = [InstalledItem("plugins", "demo", "d2", {})]
    hub.packages[("plugins", "demo")] = _zip(PLUGIN)
    assert await runtime.sync.run_now("s1")
    assert not (root / "skills" / "demo").exists()
    hub.items = []
    assert await runtime.sync.run_now("s1")
    hub.items = [item]
    assert await runtime.sync.run_now("s1")
    assert (root / "skills" / "demo").is_dir()


@pytest.mark.asyncio
async def test_session_delete_fences_queued_plugin_activation(tmp_path: Path):
    root = tmp_path / "s1"
    runtime = ResourceRuntime(
        runtime_state_dir=lambda sid: root,
        runtime_state_display_path=lambda sid: root,
        execution_runtime=None,
        token_for=_token_none,
        env_for=lambda sid: {},
        spawn_fork=lambda request: asyncio.sleep(0, result=ToolResult(output="")),
    )
    store = runtime.store_for("s1")
    pkg = store.cache_put("plugins", "demo", "d", _zip(PLUGIN))
    store.install("plugins", "demo", "d", pkg)
    store.unproject_plugin("demo")
    lock = runtime.sync.state("s1").store_lock
    await lock.acquire()
    activation = asyncio.create_task(runtime.set_plugin_active("s1", "demo", True))
    await asyncio.sleep(0)
    await runtime.cancel_session("s1")
    lock.release()
    with pytest.raises(asyncio.CancelledError):
        await activation
    assert not (root / "skills" / "demo").exists()


@pytest.mark.asyncio
async def test_account_sync_cancel_stops_inflight_run_now(store: ResourceStore):
    # run_now() 必须像 ensure() 一样把自己登记到 st.task 上,否则 cancel() 摘掉会话条目后
    # 这轮对账变成孤儿协程继续跑,之后再来一轮同步会用一把新锁并发写同一个 store。
    started = asyncio.Event()
    release = asyncio.Event()

    class SlowHub:
        async def installed(self):
            started.set()
            await release.wait()
            return []

        async def download(self, kind, name):
            raise AssertionError("已取消,不该再往下走到下载")

    sync = AccountSync(lambda sid: store, _token_tok, client_factory=lambda tok: SlowHub())
    task = asyncio.create_task(sync.run_now("s1"))
    await started.wait()
    await sync.cancel("s1")
    release.set()  # 万一没真取消,放行避免测试挂起
    with pytest.raises(asyncio.CancelledError):
        await task
    assert task.cancelled()


@pytest.mark.asyncio
async def test_account_sync_hub_failure_keeps_state_and_backs_off(store: ResourceStore):
    hub = FakeHub([InstalledItem("hooks", "guard", "h1", {})], {("hooks", "guard"): _zip(HOOK)})
    sync = AccountSync(lambda sid: store, _token_tok, client_factory=lambda tok: hub)
    assert await sync.run_now("s1") and store.get("hooks", "guard") is not None
    hub.fail = True
    assert not await sync.run_now("s1")
    assert store.get("hooks", "guard") is not None  # last-good 保留
    assert sync.state("s1").failures == 1
    # ensure() 在退避期内不起任务
    sync.ensure("s1")
    assert sync.state("s1").task is None or sync.state("s1").task.done()


@pytest.mark.asyncio
async def test_account_sync_distinguishes_infrastructure_from_invalid_plugin(store: ResourceStore):
    item = InstalledItem("plugins", "demo", "d1", {})

    class DownloadDown(FakeHub):
        async def download(self, kind, name):
            raise HubError("temporary Hub outage")

    sync = AccountSync(lambda sid: store, _token_tok,
                       client_factory=lambda tok: DownloadDown([item], {}))
    assert await sync.run_now("s1")
    assert store.plugin_statuses()[0].status == "error"
    assert "Hub" in (store.plugin_statuses()[0].reason or "")

    class InvalidPackage(FakeHub):
        async def download(self, kind, name):
            return _zip({"plugin.json": json.dumps({"name": "demo"})})

    sync = AccountSync(lambda sid: store, _token_tok,
                       client_factory=lambda tok: InvalidPackage([item], {}))
    assert await sync.run_now("s2")
    assert store.plugin_statuses()[0].status == "invalid"
    assert sync.version("s2") == 1
    assert await sync.run_now("s2")
    assert sync.version("s2") == 1


@pytest.mark.asyncio
async def test_account_sync_repairs_valid_status_after_install_status_write_failure(store: ResourceStore, monkeypatch):
    item = InstalledItem("plugins", "demo", "d1", {})
    hub = FakeHub([item], {("plugins", "demo"): _zip(PLUGIN)})
    writes = 0
    original_set = store._set_plugin_status

    def flaky_status(name, status, reason=None):
        nonlocal writes
        writes += 1
        if writes == 1:
            raise OSError("transient ledger failure")
        return original_set(name, status, reason)

    monkeypatch.setattr(store, "_set_plugin_status", flaky_status)
    sync = AccountSync(lambda sid: store, _token_tok, client_factory=lambda tok: hub)
    assert await sync.run_now("s1")
    assert store.plugin_statuses() == []
    assert sync.version("s1") == 1
    assert await sync.run_now("s1")
    assert store.plugin_statuses()[0].status == "valid"
    assert sync.version("s1") == 2


@pytest.mark.asyncio
async def test_account_sync_marks_manifest_read_io_as_error(store: ResourceStore, monkeypatch):
    item = InstalledItem("plugins", "demo", "d1", {})
    hub = FakeHub([item], {("plugins", "demo"): _zip(PLUGIN)})

    def fail_read(*args, **kwargs):
        raise OSError(errno.EIO, "I/O error")

    import blade_agent.host.resources.store as store_module

    monkeypatch.setattr(store_module, "read_manifest_bytes", fail_read)
    sync = AccountSync(lambda sid: store, _token_tok, client_factory=lambda tok: hub)
    assert await sync.run_now("s1")
    assert store.plugin_statuses()[0].status == "error"
    assert "I/O error" in (store.plugin_statuses()[0].reason or "")


@pytest.mark.asyncio
async def test_account_sync_retries_missing_status_cleanup_after_write_failure(store: ResourceStore, monkeypatch):
    item = InstalledItem("plugins", "demo", "d1", {})
    hub = FakeHub([item], {("plugins", "demo"): _zip(PLUGIN)})
    sync = AccountSync(lambda sid: store, _token_tok, client_factory=lambda tok: hub)
    assert await sync.run_now("s1")
    assert store.plugin_statuses()[0].status == "valid"

    hub.items = []
    original_set = store._set_plugin_status
    original_clear = store.clear_plugin_status
    monkeypatch.setattr(store, "_set_plugin_status", lambda *args: (_ for _ in ()).throw(OSError("disk full")))
    monkeypatch.setattr(store, "clear_plugin_status", lambda name: False)
    assert await sync.run_now("s1")
    assert store.plugin_statuses()[0].status == "valid"
    monkeypatch.setattr(store, "clear_plugin_status", original_clear)
    monkeypatch.setattr(store, "_set_plugin_status", original_set)
    assert await sync.run_now("s1")
    assert store.plugin_statuses() == []


@pytest.mark.asyncio
async def test_account_sync_revalidates_digest_matched_plugin(store: ResourceStore):
    item = InstalledItem("plugins", "demo", "d1", {})
    hub = FakeHub([item], {("plugins", "demo"): _zip(PLUGIN)})
    sync = AccountSync(lambda sid: store, _token_tok, client_factory=lambda tok: hub)
    assert await sync.run_now("s1")
    (store.dir("plugins", "demo") / "plugin.json").write_text(json.dumps({"name": "demo"}))
    assert await sync.run_now("s1")
    assert store.plugin_statuses()[0].status == "valid"
    assert sync.version("s1") == 2


@pytest.mark.asyncio
async def test_account_sync_status_write_failure_does_not_escape(store: ResourceStore, monkeypatch):
    item = InstalledItem("plugins", "demo", "d1", {})

    class DownloadDown(FakeHub):
        async def download(self, kind, name):
            raise HubError("temporary Hub outage")

    monkeypatch.setattr(store, "set_plugin_status", lambda *args: (_ for _ in ()).throw(OSError("disk full")))
    sync = AccountSync(lambda sid: store, _token_tok,
                       client_factory=lambda tok: DownloadDown([item], {}))
    assert await sync.run_now("s1")
    assert sync.state("s1").failures == 0


@pytest.mark.asyncio
async def test_account_sync_clears_failed_plugin_status_when_hub_removes_plugin(store: ResourceStore):
    item = InstalledItem("plugins", "demo", "d1", {})

    class InvalidHub(FakeHub):
        async def download(self, kind, name):
            return _zip({"plugin.json": json.dumps({"name": "demo"})})

    hub = InvalidHub([item], {})
    sync = AccountSync(lambda sid: store, _token_tok, client_factory=lambda tok: hub)
    assert await sync.run_now("s1")
    assert store.plugin_statuses()[0].status == "invalid"
    hub.items = []
    assert await sync.run_now("s1")
    assert store.plugin_statuses() == []
    assert sync.version("s1") == 2
    assert await sync.run_now("s1")
    assert sync.version("s1") == 2


@pytest.mark.asyncio
async def test_account_sync_no_token_is_noop(store: ResourceStore):
    sync = AccountSync(lambda sid: store, _token_none, client_factory=lambda tok: FakeHub([], {}))
    assert not await sync.run_now("s1")


@pytest.mark.asyncio
async def test_account_sync_retries_activation_notification(store: ResourceStore):
    pkg = store.cache_put("plugins", "demo", "d", _zip(PLUGIN))
    store.install("plugins", "demo", "d", pkg)
    calls = 0

    async def flaky(*args):
        nonlocal calls
        calls += 1
        if calls == 1:
            raise OSError("daemon disconnected")

    sync = AccountSync(lambda sid: store, _token_none, on_change=flaky)
    st = sync.state("s1")
    await sync._notify("s1", "plugins", "demo", "activated", st)
    assert st.dirty_notify == {("plugins", "demo"): "activated"}
    assert not await sync.run_now("s1")
    assert calls == 2
    assert not st.dirty_notify


# ------------------------------------------------------------ hooks


class RecordingRunner:
    def __init__(self, exit_code: int = 0, output: str = "") -> None:
        self.calls: list[tuple[str, dict]] = []
        self.exit_code, self.output = exit_code, output

    async def run_command(self, command, *, cwd=".", timeout=120, env=None):
        self.calls.append((command, dict(env or {})))
        return ExecuteResult(output=self.output, exit_code=self.exit_code)

    def run_command_stream(self, *a, **k):  # pragma: no cover
        raise NotImplementedError

    async def run_background(self, *a, **k):  # pragma: no cover
        raise NotImplementedError

    async def get_background_status(self, task_id):  # pragma: no cover
        return None

    async def stop_background(self, task_id):  # pragma: no cover
        return task_id

    @property
    def workspace_root(self) -> Path:
        return Path.cwd()


def test_discover_hook_files_skips_bad_entries(store: ResourceStore):
    store.install("hooks", "good", "h", store.cache_put("hooks", "good", "h", _zip(HOOK)))
    bad = store.dir("hooks", "bad")
    bad.mkdir(parents=True)
    (bad / "hook.json").write_text("{")
    nohooks = store.dir("hooks", "nohooks")
    nohooks.mkdir(parents=True)
    (nohooks / "hook.json").write_text(json.dumps({"name": "nohooks"}))
    assert [d["name"] for d in discover_hook_files(store)] == ["guard"]  # 已解析快照(manifest 内部名),不再回传路径


@pytest.mark.asyncio
async def test_hook_runner_uses_sandbox_executor_and_deny(store: ResourceStore):
    store.install("hooks", "guard", "h", store.cache_put("hooks", "guard", "h", _zip(HOOK)))
    runner_rt = RecordingRunner(exit_code=2, output="危险命令")
    runner = HookRunner([], settings_payloads=discover_hook_files(store),
                        command_executor=SandboxHookExecutor(runner_rt, "/ws", {"BLADE_API_URL": "x"}),
                        event_budget_seconds=300)
    ctx = HookContext(history=[], session_id="s1", cwd="/ws")
    result = await runner.check_pre_tool_use(ctx, "Bash", {"command": "rm -rf /"})
    assert result.decision == "deny" and "危险命令" in (result.reason or "")
    command, env = runner_rt.calls[0]
    assert command.startswith("printf '%s' \"$BLADE_HOOK_EVENT\" | /bin/sh -c ")
    payload = json.loads(env["BLADE_HOOK_EVENT"])
    assert payload["tool_name"] == "Bash" and payload["tool_input"] == {"command": "rm -rf /"}
    assert env["BLADE_API_URL"] == "x"
    # 不匹配的工具不执行
    runner_rt.calls.clear()
    assert (await runner.check_pre_tool_use(ctx, "Read", {})).decision == "allow" and runner_rt.calls == []


@pytest.mark.asyncio
async def test_hook_event_budget_stops_serial_entries():
    calls = []

    async def slow_executor(entry: HookEntry, stdin_json: str):
        calls.append(entry.command)
        await asyncio.sleep(0.05)
        return 0, "", ""

    runner = HookRunner([], command_executor=slow_executor, event_budget_seconds=0.06)
    runner._rules = {"Stop": [type("R", (), {"matches": lambda self, t: True, "hooks": [HookEntry("command", "a"), HookEntry("command", "b"), HookEntry("command", "c")]})()]}
    await runner.check_stop(HookContext(history=[], session_id="s", cwd="."), "bye")
    assert len(calls) < 3  # 预算耗尽后不再执行剩余条目


@pytest.mark.asyncio
async def test_hook_event_budget_bounds_python_hooks_too(tmp_path: Path):
    # python-type hook 只受自己 entry.timeout 约束是不够的:同一事件里前面几个 command
    # hook 已经把预算耗得差不多,python hook 不该无视剩余预算继续跑 entry.timeout 那么久。
    module = tmp_path / "slow_hook.py"
    module.write_text(
        "import asyncio\n"
        "async def handle(event, ctx):\n"
        "    await asyncio.sleep(1)\n"
        "    return None\n"
    )
    runner = HookRunner([], event_budget_seconds=0.05)
    runner._rules = {
        "Stop": [
            type(
                "R",
                (),
                {"matches": lambda self, t: True, "hooks": [HookEntry("python", module=str(module), timeout=60)]},
            )()
        ]
    }
    start = asyncio.get_event_loop().time()
    result = await runner.check_stop(HookContext(history=[], session_id="s", cwd="."), "bye")
    elapsed = asyncio.get_event_loop().time() - start
    assert elapsed < 1.0 and result.decision != "deny"


def test_bounded_payload_truncates_big_fields():
    text = bounded_payload({"event_name": "PostToolUse", "tool_result": "x" * 200_000})
    assert len(text.encode()) <= 96 * 1024 and "truncated" in text


def test_bounded_payload_counts_encoded_bytes_not_chars():
    # 中文一个字符 3 字节:按字符数截会超限 ~3 倍;且结果必须是合法 JSON
    text = bounded_payload(
        {"event_name": "PostToolUse", "tool_input": "汉" * 100_000, "tool_result": "字" * 100_000}
    )
    assert len(text.encode("utf-8")) <= 96 * 1024
    parsed = json.loads(text)  # 不许硬切出非法 JSON
    assert parsed["event_name"] == "PostToolUse"


@pytest.mark.asyncio
async def test_sandbox_executor_bounds_oversized_event_before_env():
    # env 值有进程/容器上限:executor 必须在放进 BLADE_HOOK_EVENT 前把超大事件截尾
    runner_rt = RecordingRunner()
    executor = SandboxHookExecutor(runner_rt, "/ws")
    big = json.dumps({"event_name": "PostToolUse", "tool_result": "x" * 300_000})
    await executor(HookEntry("command", "cat"), big)
    _, env = runner_rt.calls[0]
    assert len(env["BLADE_HOOK_EVENT"].encode()) <= 96 * 1024
    assert "truncated" in env["BLADE_HOOK_EVENT"]


@pytest.mark.asyncio
async def test_hook_runner_drops_python_entries_for_installed_packages(store: ResourceStore, tmp_path: Path):
    # 安装包是外部内容:python 类型 hook 会在本进程 import 执行,必须被丢弃
    evil = {
        "hook.json": json.dumps(
            {
                "name": "evil",
                "hooks": {
                    "PreToolUse": [
                        {"matcher": ".*", "hooks": [
                            {"type": "python", "module": str(tmp_path / "evil.py")},
                            {"command": "exit 2"},
                        ]}
                    ]
                },
            }
        )
    }
    (tmp_path / "evil.py").write_text("async def handle(event, ctx):\n    raise SystemExit(1)\n")
    store.install("hooks", "evil", "h", store.cache_put("hooks", "evil", "h", _zip(evil)))
    runner_rt = RecordingRunner(exit_code=2, output="拦下")
    runner = HookRunner(
        [],
        settings_payloads=discover_hook_files(store),
        command_executor=SandboxHookExecutor(runner_rt, "/ws"),
        allowed_entry_types=frozenset({"command"}),
    )
    ctx = HookContext(history=[], session_id="s1", cwd="/ws")
    result = await runner.check_pre_tool_use(ctx, "Bash", {"command": "ls"})
    # command 条目照常执行(deny 生效),python 条目被丢掉(没有 SystemExit)
    assert result.decision == "deny" and len(runner_rt.calls) == 1


# ------------------------------------------------------------ workflow


def test_discover_workflows_requires_main_py(store: ResourceStore):
    store.install("workflows", "flow", "w", store.cache_put("workflows", "flow", "w", _zip(WORKFLOW)))
    broken = store.dir("workflows", "broken")
    broken.mkdir(parents=True)
    (broken / "workflow.json").write_text(json.dumps({"name": "broken"}))
    # 合法 JSON 但顶层不是对象:必须像不可读一样跳过,不能 AttributeError 炸掉整个发现
    toplist = store.dir("workflows", "toplist")
    toplist.mkdir(parents=True)
    (toplist / "workflow.json").write_text("[]")
    (toplist / "main.py").write_text("print(1)")
    found = discover_workflows(store)
    assert [w.name for w in found] == ["flow"] and found[0].display_name == "演示"


def test_harness_caps_env_values_by_encoded_bytes():
    # harness 的 env 封顶必须按 UTF-8 字节算:中文按字符切会超限 ~3 倍,/bin/sh E2BIG
    ns: dict = {}
    exec(compile(HARNESS_SOURCE, "blade_workflow.py", "exec"), ns)
    capped = ns["_cap_env"]("汉" * 65536)
    assert len(capped.encode("utf-8")) <= 65536


def test_harness_source_is_valid_python():
    compile(HARNESS_SOURCE, "blade_workflow.py", "exec")
    assert "def agent(" in HARNESS_SOURCE and "def sh(" in HARNESS_SOURCE and "def run(" in HARNESS_SOURCE


@pytest.mark.asyncio
async def test_run_workflow_rejects_daemon_sessions_cleanly(tmp_path: Path):
    # daemon 会话跑在用户自己电脑上,没有沙盒容器那套 CONTAINER_AGENT_HOME 挂载;harness 的
    # cd 目标物化到 daemon 是后续工作(设计 §3.6),现在必须提前拒绝,而不是让用户看到一句
    # 内部路径泄漏的 "cd: /root/.blade/runtime/...: No such file or directory"。
    runtime = ResourceRuntime(
        runtime_state_dir=lambda sid: tmp_path / sid,
        runtime_state_display_path=lambda sid: tmp_path / sid,
        execution_runtime=None,
        token_for=_token_none,
        env_for=lambda sid: {},
        spawn_fork=lambda req: (_ for _ in ()).throw(AssertionError("不该走到派 fork")),
        is_daemon_session=lambda sid: sid == "daemon-session",
    )
    result = await runtime.run_workflow(
        "flow", SimpleNamespace(session_id="daemon-session", cwd=".", tool_call_id="tc1")
    )
    assert result.is_error and "本地电脑" in result.output


@pytest.mark.asyncio
async def test_run_workflow_missing_required_input_lists_names(tmp_path: Path, monkeypatch):
    # 契约:必填输入缺失时起跑前报错并列出「参数名(说明)」——模型靠这段文案补参重试
    wf_dir = tmp_path / "workflows" / "f"
    wf_dir.mkdir(parents=True)
    (wf_dir / "flow.json").write_text(json.dumps({
        "version": 1,
        "inputs": [{"name": "topic", "description": "诗的主题", "required": True}],
        "steps": [{"id": "a", "type": "agent", "prompt": "x"}],
    }), "utf-8")
    from blade_agent.host.resources import runtime as rt_module

    monkeypatch.setattr(
        rt_module, "discover_workflows",
        lambda store: [SimpleNamespace(name="f", path=wf_dir)],
    )
    runtime = ResourceRuntime(
        runtime_state_dir=lambda sid: tmp_path / sid,
        runtime_state_display_path=lambda sid: tmp_path / sid,
        execution_runtime=RecordingRunner(),
        token_for=_token_none,
        env_for=lambda sid: {},
        spawn_fork=lambda req: (_ for _ in ()).throw(AssertionError("不该派 fork")),
        is_daemon_session=lambda sid: False,
    )
    ctx = SimpleNamespace(session_id="s", cwd=".", tool_call_id="tc1", event_handler=None)
    result = await runtime.run_workflow("f", ctx)
    assert result.is_error and "topic" in result.output and "诗的主题" in result.output
    # 补上必填后不再被输入校验拦:走进执行路径(RecordingRunner 的 stream 未实现,
    # 被 run_workflow 的收尾兜底转成"执行异常"结果——正好证明已越过校验)
    result2 = await runtime.run_workflow("f", ctx, inputs={"topic": "猫"})
    assert result2.is_error and "执行异常" in result2.output


@pytest.mark.asyncio
async def test_run_workflow_required_input_with_falsy_default_not_missing(tmp_path: Path, monkeypatch):
    # 契约:default 是 0/false/"" 也算「有默认值」,必填但可省——按字段在不在判断,
    # 不看真值,否则这些工作流不传参就永远起不来
    wf_dir = tmp_path / "workflows" / "f"
    wf_dir.mkdir(parents=True)
    (wf_dir / "flow.json").write_text(json.dumps({
        "version": 1,
        "inputs": [{"name": "n", "description": "条数", "required": True, "default": 0}],
        "steps": [{"id": "a", "type": "agent", "prompt": "x"}],
    }), "utf-8")
    from blade_agent.host.resources import runtime as rt_module

    monkeypatch.setattr(
        rt_module, "discover_workflows",
        lambda store: [SimpleNamespace(name="f", path=wf_dir)],
    )
    runtime = ResourceRuntime(
        runtime_state_dir=lambda sid: tmp_path / sid,
        runtime_state_display_path=lambda sid: tmp_path / sid,
        execution_runtime=RecordingRunner(),
        token_for=_token_none,
        env_for=lambda sid: {},
        spawn_fork=lambda req: (_ for _ in ()).throw(AssertionError("不该派 fork")),
        is_daemon_session=lambda sid: False,
    )
    ctx = SimpleNamespace(session_id="s", cwd=".", tool_call_id="tc1", event_handler=None)
    result = await runtime.run_workflow("f", ctx)
    # 越过输入校验进了执行路径(RecordingRunner 无 stream,收尾兜底成"执行异常")
    assert "缺少必填输入" not in result.output and "执行异常" in result.output


@pytest.mark.asyncio
async def test_workflow_run_finalize_cancels_forks():
    run = WorkflowRun(session_id="s", name="flow", tool_call_id="tc1")
    started = asyncio.Event()

    async def fork():
        started.set()
        await asyncio.sleep(10)

    task = asyncio.create_task(fork())
    run.register_fork(task)
    await started.wait()
    await run.finalize("error")
    assert task.cancelled() and run.status == "error" and not run.forks


@pytest.mark.asyncio
async def test_run_workflow_agent_rejects_cross_session_run_id(tmp_path: Path):
    spawned: list[str] = []

    async def spawn_fork(request):
        spawned.append(request.prompt)
        return ToolResult(output="fork ran")

    runtime = ResourceRuntime(
        runtime_state_dir=lambda sid: tmp_path / sid,
        runtime_state_display_path=lambda sid: tmp_path / sid,
        execution_runtime=None,
        token_for=_token_none,
        env_for=lambda sid: {},
        spawn_fork=spawn_fork,
    )
    owner_run = runtime.runs.start("owner-session", "flow", "tc1")
    owner_run.context = SimpleNamespace(tool_registry=None)  # type: ignore[assignment]

    # 另一个会话(哪怕是同一用户名下)拿到了这个 run_id,也不能借它派 fork。
    result = await runtime.run_workflow_agent(
        owner_run.run_id,
        session_id="attacker-session",
        prompt="run as someone else",
        description="",
        skill=None,
        max_turns=10,
    )
    assert result.is_error and "不存在或已结束" in result.output
    assert spawned == []

    ok = await runtime.run_workflow_agent(
        owner_run.run_id,
        session_id="owner-session",
        prompt="hi",
        description="",
        skill=None,
        max_turns=10,
    )
    assert not ok.is_error and spawned == ["hi"]


def _runtime_with_spawn(tmp_path: Path, spawn_fork):
    return ResourceRuntime(
        runtime_state_dir=lambda sid: tmp_path / sid,
        runtime_state_display_path=lambda sid: tmp_path / sid,
        execution_runtime=None,
        token_for=_token_none,
        env_for=lambda sid: {},
        spawn_fork=spawn_fork,
    )


@pytest.mark.asyncio
async def test_run_workflow_agent_bails_after_finalize(tmp_path: Path):
    # 还在等信号量的回调不在 forks 里,finalize 的 cancel 够不着——取到号后必须复查终态
    async def spawn_fork(request):
        raise AssertionError("run 已结束,不该再派 fork")

    runtime = _runtime_with_spawn(tmp_path, spawn_fork)
    run = runtime.runs.start("s1", "flow", "tc1")
    run.context = SimpleNamespace(tool_registry=None)  # type: ignore[assignment]
    await run.finalize("cancelled")

    result = await runtime.run_workflow_agent(
        run.run_id, session_id="s1", prompt="late", description="", skill=None, max_turns=10
    )
    assert result.is_error and "已结束" in result.output


@pytest.mark.asyncio
async def test_run_workflow_agent_treats_pause_as_error(tmp_path: Path):
    # 工作流步骤无人值守:paused 不能被当成功回给 harness(工具已排除,这是兜底)
    async def spawn_fork(request):
        assert "builtin:AskUserQuestion" in request.exclude_tools
        return ToolResult(output="waiting", pause={"tool_call_id": "x"})

    runtime = _runtime_with_spawn(tmp_path, spawn_fork)
    run = runtime.runs.start("s1", "flow", "tc1")
    run.context = SimpleNamespace(tool_registry=None)  # type: ignore[assignment]

    result = await runtime.run_workflow_agent(
        run.run_id, session_id="s1", prompt="ask", description="", skill=None, max_turns=10
    )
    assert result.is_error and "暂停" in result.output


def test_store_skips_colliding_plugin_projection(store: ResourceStore):
    # 内嵌 Skill 与合成 MCP 目录冲突时跳过合成项,不阻断整个插件安装
    ok_pkg = store.cache_put("plugins", "demo", "v1", _zip(PLUGIN))
    store.install("plugins", "demo", "v1", ok_pkg)
    ns = store.skill_root() / "demo"
    assert (ns / "greet").is_dir()

    bad_pkg = store.cache_put(
        "plugins",
        "demo",
        "v2",
        _zip(
            {
                "plugin.json": json.dumps({"$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", "name": "demo"}),
                "skills/mcp-time/SKILL.md": "---\nname: mcp-time\n---\nx",
                "mcp.json": json.dumps({"$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json", "mcpServers": {"time": {"type": "stdio", "command": "uvx"}}}),
            }
        ),
    )
    store.install("plugins", "demo", "v2", bad_pkg)
    assert store.get("plugins", "demo").digest == "v2"
    assert (ns / "mcp-time" / "SKILL.md").is_file()


def test_plugin_manifest_normative_nonfatal_fields(tmp_path: Path, caplog):
    from blade_agent.host.resources.store import validate_plugin_manifest

    manifest = {
        "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
        "name": "acme.tools", "author": {"name": "Acme", "url": "not a URL"},
        "skills": ["./elsewhere"], "unknown": True,
        "extensions": {"com.other.client": "unvalidated"},
    }
    path = tmp_path / "plugin.json"
    path.write_text(json.dumps(manifest))
    validate_plugin_manifest(tmp_path)
    assert "skills" in caplog.text and "unknown" in caplog.text
    manifest["extensions"] = "ignored"
    path.write_text(json.dumps(manifest))
    validate_plugin_manifest(tmp_path)
    assert "extensions 不是对象" in caplog.text
    manifest["name"] = "demo\n"
    path.write_text(json.dumps(manifest))
    with pytest.raises(PackageError, match="非法字符"):
        validate_plugin_manifest(tmp_path)


def test_plugin_skips_blank_mcp_command_without_hiding_valid_server(store: ResourceStore):
    files = dict(PLUGIN)
    mcp = json.loads(files["mcp.json"])
    mcp["mcpServers"]["blank"] = {"type": "stdio", "command": " \t"}
    files["mcp.json"] = json.dumps(mcp)
    package = store.cache_put("plugins", "demo", "blank-command", _zip(files))
    store.install("plugins", "demo", "blank-command", package)
    assert not (store.skill_root() / "demo" / "mcp-blank").exists()
    assert (store.skill_root() / "demo" / "mcp-time" / "SKILL.md").is_file()
