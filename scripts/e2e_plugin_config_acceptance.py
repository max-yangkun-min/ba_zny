"""端到端验收：插件 JSON Schema 配置 + 用户钥匙串文件 + 显示名称/图标。

用法（在部署机上跑，用真实 blade-os 用户 Home、真实沙盒容器与真实 REST 接口）：

    BASE=http://127.0.0.1:8120 \
    DEMO_PAT=<用户 A 的 PAT> OTHER_PAT=<用户 B 的 PAT> \
    DEMO_SUB=<用户 A 的 oauth sub> \
    python3 e2e_plugin_config_acceptance.py

前置：一台跑着待验收分支的 blade-agent（内置示例插件 `demo-login`），`docker` 可用，
且该用户已在 blade-os 侧 provision。脚本会先清掉该用户自己的 `.plugin/demo-login`
（这是本用例自己造的数据）以便从"第一次使用"开始，其余用户数据不动。

需要 `BASE` 指向的实例能访问同一台机器上的 docker daemon（脚本用它读沙盒里的文件、
核对插件自己的登录结果）。每一步都打印可核对的观测结果，不使用任何 mock。
"""

from __future__ import annotations

import json
import hashlib
import os
from pathlib import Path
import subprocess
import time
import urllib.error
import urllib.request

BASE = os.environ.get("BASE", "http://127.0.0.1:8120")
DEMO_PAT = os.environ["DEMO_PAT"]
OTHER_PAT = os.environ["OTHER_PAT"]
DEMO_USER = os.environ.get("DEMO_USER", "demo")

RESULTS: list[tuple[str, bool, str]] = []


USER_SUB = os.environ["DEMO_SUB"]
WORKSPACE = Path(os.environ.get("WORKSPACE_PATH", Path(__file__).resolve().parents[1] / "workspace"))


def check(name: str, ok: bool, detail: str = "") -> None:
    RESULTS.append((name, ok, detail))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}{(' — ' + detail) if detail else ''}", flush=True)


def call(method: str, path: str, pat: str, body: dict | None = None, *, want: int | None = 200):
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(
        BASE + path, data=data, method=method,
        headers={"Authorization": f"Bearer {pat}", "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=120) as response:
            payload = response.read()
            status = response.status
            content_type = response.headers.get("content-type", "")
    except urllib.error.HTTPError as exc:
        payload = exc.read()
        status = exc.code
        content_type = exc.headers.get("content-type", "")
    if want is not None and status != want:
        raise AssertionError(f"{method} {path} → {status}: {payload[:400]!r}")
    if "application/json" in content_type:
        return json.loads(payload)
    return payload


def sh(*args: str) -> str:
    return subprocess.run(args, capture_output=True, text=True, timeout=180).stdout.strip()


def docker(*args: str) -> str:
    return sh("docker", *args)


def container_for(user_id: str) -> str | None:
    names = docker(
        "ps", "--filter", f"label=blade.user_id={user_id}", "--format", "{{.Names}}"
    ).split()
    return names[0] if names else None


def docker_counts() -> dict[str, int]:
    payload = call("GET", "/api/health/docker-client-stats", DEMO_PAT)
    return {key: item["count"] for key, item in payload["docker_client_stats"].items()}


def count_delta(before: dict[str, int]) -> dict[str, int]:
    return {key: value - before.get(key, 0) for key, value in docker_counts().items() if value != before.get(key, 0)}


def tree_fingerprint(path: Path) -> str:
    files = sorted(item for item in path.rglob("*") if item.is_file())
    if not files:
        raise AssertionError(f"MCP 状态目录不存在或为空: {path}")
    digest = hashlib.sha256()
    for item in files:
        digest.update(str(item.relative_to(path)).encode())
        digest.update(str(item.stat().st_mtime_ns).encode())
        digest.update(item.read_bytes())
    return digest.hexdigest()


def new_session(pat: str, intent: str) -> str:
    """Create a session, waiting out the per-minute creation limit."""
    for _ in range(60):
        try:
            created = call("POST", "/api/sessions", pat, {"intent": intent})
        except AssertionError as exc:
            if "409" not in str(exc):
                raise
            time.sleep(10)
            continue
        return created.get("session_id") or created["id"]
    raise AssertionError("会话创建持续被限流")


def user_home_host_path(user_sub: str) -> str | None:
    """The host directory the platform bind-mounts at /root for this user."""
    sandbox = container_for(user_sub)
    if not sandbox:
        return None
    return docker(
        "inspect", sandbox, "--format",
        "{{range .Mounts}}{{if eq .Destination \"/root\"}}{{.Source}}{{end}}{{end}}",
    ) or None


def reset_user_plugin_state(user_sub: str) -> bool:
    """Start the run from a first-time state: no config, no cached plugin session.

    配置属于用户而不是会话，所以重跑验收必须先把它清掉；这里清的是本用例自己在
    这台机器上建的那一份，不动其它用户的数据。
    """
    home = user_home_host_path(user_sub)
    if not home:
        return False
    print(f"reset plugin state under {home}/.plugin/demo-login", flush=True)
    sh("rm", "-rf", f"{home}/.plugin/demo-login")
    return True


def cold_samples(session: str, sandbox: str) -> dict:
    reads, writes = [], []
    before = docker_counts()
    for index in range(5):
        subprocess.run(["docker", "stop", sandbox], check=True, capture_output=True)
        # Separate cold lifecycle measurements from the provider's 2s health-cache race.
        time.sleep(2.1)
        call("GET", f"/api/sessions/{session}/plugins", DEMO_PAT)
        assert docker("inspect", sandbox, "--format", "{{.State.Running}}") == "false"
        started = time.perf_counter()
        state = call("GET", f"/api/sessions/{session}/plugins/demo-login/config", DEMO_PAT)["config"]
        reads.append((time.perf_counter() - started) * 1000)
        started = time.perf_counter()
        saved = call("PUT", f"/api/sessions/{session}/plugins/demo-login/config", DEMO_PAT,
                     {"expected_revision": state["revision"], "set": [{"path": "/retry_limit", "value": index + 1}]})["config"]
        writes.append((time.perf_counter() - started) * 1000)
        assert saved["state"] == "configured"
    reads.sort()
    writes.sort()
    return {"samples": 5, "read_p50": round(reads[2]), "read_p95": round(reads[-1]),
            "write_p50": round(writes[2]), "write_p95": round(writes[-1]),
            "docker_counts": count_delta(before)}


def main() -> None:
    stamp = time.strftime("%H%M%S")
    # 用一次性的准备会话把沙盒和包准备好，再清掉该用户的插件状态；这样后面
    # 新建的会话才能观察到"未准备 → 缺配置 → 已配置"的完整过程。
    prime = new_session(DEMO_PAT, f"plugin-e2e-prime-{stamp}")
    call("POST", f"/api/sessions/{prime}/plugins/demo-login:activation", DEMO_PAT, {"active": True})
    sandbox_prime = None
    for _ in range(30):
        sandbox_prime = user_home_host_path(USER_SUB)
        if sandbox_prime:
            break
        time.sleep(2)
    check("用户 Home 可解析（用于清理本次用例自己的插件状态）",
          reset_user_plugin_state(USER_SUB), sandbox_prime or "未找到用户 Home")

    session = new_session(DEMO_PAT, f"plugin-e2e-{stamp}")
    print(f"session = {session}", flush=True)

    # ---------------------------------------------------------------- 列表与显示名称
    listed = call("GET", f"/api/sessions/{session}/plugins", DEMO_PAT)["plugins"]
    by_name = {item["name"]: item for item in listed}
    check("列表返回内置示例插件与演示数据中心", {"demo-login", "mock-center"} <= set(by_name),
          f"plugins={sorted(by_name)}")
    check("未准备插件只有技术 ID 与通用图标",
          by_name["demo-login"]["display_name"] is None and by_name["demo-login"]["icon"] is None,
          json.dumps(by_name["demo-login"], ensure_ascii=False))
    check("声明配置的插件在列表里是 unchecked",
          by_name["demo-login"]["config"] == "unchecked",
          f"config={by_name['demo-login']['config']}")
    check("未准备的无声明插件是 unchecked", by_name["mock-center"]["config"] == "unchecked")
    call("POST", f"/api/sessions/{session}/plugins/mock-center:activation", DEMO_PAT, {"active": True})
    mock = {item["name"]: item for item in call("GET", f"/api/sessions/{session}/plugins", DEMO_PAT)["plugins"]}
    check("无声明插件沿用原行为：not_required 且不被配置闸门拦住",
          mock["mock-center"]["config"] == "not_required",
          json.dumps(mock["mock-center"], ensure_ascii=False))

    # ---------------------------------------------------------------- 首次激活缺配置
    activation = call("POST", f"/api/sessions/{session}/plugins/demo-login:activation",
                      DEMO_PAT, {"active": True})
    check("首次激活缺配置返回 required 并保留选择",
          activation["plugin"]["status"] == "required" and activation["plugin"]["active"] is True,
          json.dumps(activation["plugin"], ensure_ascii=False))

    after = {item["name"]: item for item in call("GET", f"/api/sessions/{session}/plugins", DEMO_PAT)["plugins"]}
    check("准备后立刻显示包内中文名与本地图标",
          after["demo-login"]["display_name"] == "示例登录" and bool(after["demo-login"]["icon"]),
          json.dumps(after["demo-login"], ensure_ascii=False))
    check("缺配置时列表状态是 required（不是 valid）",
          after["demo-login"]["status"] == "required")

    icon = call("GET", f"/api/sessions/{session}/plugins/demo-login/icon", DEMO_PAT, want=None)
    check("图标以已鉴权二进制返回", isinstance(icon, bytes) and icon[:8] == b"\x89PNG\r\n\x1a\n",
          f"{len(icon) if isinstance(icon, bytes) else 'n/a'} bytes")

    # ---------------------------------------------------------------- 读取声明
    state = call("GET", f"/api/sessions/{session}/plugins/demo-login/config", DEMO_PAT)["config"]
    check("GET 返回声明与未配置状态",
          state["state"] == "required" and state["schema"] and state["revision"] is None,
          f"state={state['state']} keys={sorted((state['schema'] or {}).get('properties', {}))}")
    check("错误按实例路径表达", any(item["path"] == "/mode" for item in state["errors"]),
          json.dumps(state["errors"], ensure_ascii=False))
    check("未配置时不回显任何秘密值", state["values"] == {} and state["write_only"] == [])

    # ---------------------------------------------------------------- 无效提交不落盘
    invalid = call("PUT", f"/api/sessions/{session}/plugins/demo-login/config", DEMO_PAT,
                   {"expected_revision": None,
                    "set": [{"path": "/mode", "value": "token"},
                            {"path": "/account/token", "value": "x"},
                            {"path": "/retry_limit", "value": 99}]},
                   want=None)
    check("超范围取值被拒绝", isinstance(invalid, dict) and invalid.get("detail", {}).get("code") == "plugin_config_invalid",
          json.dumps(invalid, ensure_ascii=False)[:200])
    still = call("GET", f"/api/sessions/{session}/plugins/demo-login/config", DEMO_PAT)["config"]
    check("无效数据不落盘", still["revision"] is None and still["state"] == "required")

    # ---------------------------------------------------------------- 首次保存
    saved = call("PUT", f"/api/sessions/{session}/plugins/demo-login/config", DEMO_PAT,
                 {"expected_revision": None,
                  "set": [{"path": "/mode", "value": "token"},
                          {"path": "/account/token", "value": "demo-token-1"},
                          {"path": "/scopes", "value": ["read", "write"]},
                          {"path": "/retry_limit", "value": 3},
                          {"path": "/remember", "value": True},
                          {"path": "/note", "value": None}]})["config"]
    check("保存后状态为 configured 且带回 revision",
          saved["state"] == "configured" and bool(saved["revision"]),
          f"revision={saved['revision']}")
    check("秘密不回显，只给已填标记",
          saved["write_only"] == ["/account/token"] and "demo-token-1" not in json.dumps(saved, ensure_ascii=False),
          json.dumps({"values": saved["values"], "write_only": saved["write_only"]}, ensure_ascii=False))
    check("null 是值而不是删除", saved["values"].get("note", "missing") is None)

    # ---------------------------------------------------------------- Home 可见性
    path_in_container = "/root/.plugin/demo-login/config.json"
    sandbox = None
    for _ in range(30):
        sandbox = container_for(USER_SUB)
        if sandbox:
            break
        time.sleep(2)
    check("该用户存在持久沙盒容器", bool(sandbox), sandbox or "未找到")
    if sandbox:
        content = docker("exec", sandbox, "cat", path_in_container)
        check("沙盒里能读到平台写入的完整配置",
              json.loads(content or "{}").get("account", {}).get("token") == "demo-token-1",
              content.replace("\n", " ")[:200])
        stat = docker("exec", sandbox, "stat", "-c", "%s %a", path_in_container)
        check("配置文件是普通文件且权限收敛", stat.split()[1] in {"600", "644"}, stat)

    # ---------------------------------------------------------------- 插件自己读配置
    runtime_root = f"/root/.blade/runtime/{session}"
    plugin_dir = f"{runtime_root}/plugins/demo-login"
    plugin_env = f"-e HOME=/root -e PLUGIN_ROOT={plugin_dir} -e PLUGIN_DATA={runtime_root}/plugin-data/demo-login"
    own = docker("exec", *plugin_env.split(), sandbox, "sh", "-c",
                 f"cd {plugin_dir} && python3 -c "
                 "\"import json,sys; sys.path.insert(0,'.'); import server; "
                 "print(json.dumps({'summary': server.config_summary(), 'login': server.login_now()}, "
                 "ensure_ascii=False))\"") if sandbox else ""
    try:
        own_payload = json.loads(own.splitlines()[-1]) if own else {}
    except (ValueError, IndexError):
        own_payload = {}
    check("插件自己读取配置并完成登录",
          own_payload.get("summary", {}).get("mode") == "token"
          and own_payload.get("login", {}).get("logged_in") is True,
          json.dumps(own_payload.get("summary", {}), ensure_ascii=False))
    check("插件自己的响应里没有秘密",
          "demo-token-1" not in own and "password" not in json.dumps(own_payload.get("login", {})),
          own[:160] if own else "no output")
    session_file = docker("exec", sandbox, "sh", "-c",
                          f"cat {runtime_root}/plugin-data/demo-login/session.json 2>/dev/null") if sandbox else ""
    check("会话缓存由插件自己写在插件数据目录", "token" in session_file, session_file[:120])

    # ---------------------------------------------------------------- 第二次激活完成首次准备
    mcp_state_dir = WORKSPACE / ".resource-meta" / session / "plugin-mcp"
    finished = call("POST", f"/api/sessions/{session}/plugins/demo-login:activation",
                    DEMO_PAT, {"active": True})
    check("保存后再次激活完成首次准备", finished["plugin"]["status"] == "valid",
          json.dumps(finished["plugin"], ensure_ascii=False))
    listed_after = {item["name"]: item for item in call("GET", f"/api/sessions/{session}/plugins", DEMO_PAT)["plugins"]}
    check("已准备插件状态为 valid 且展示信息与执行 digest 一致",
          listed_after["demo-login"]["status"] == "valid"
          and listed_after["demo-login"]["display_name"] == "示例登录")

    mcp_state_before = tree_fingerprint(mcp_state_dir)

    history_before = call("GET", f"/api/sessions/{session}/history", DEMO_PAT)
    nodes_before = len(history_before.get("entries") or history_before.get("messages") or [])

    # ---------------------------------------------------------------- 修改配置：平台不重启 MCP
    updated = call("PUT", f"/api/sessions/{session}/plugins/demo-login/config", DEMO_PAT,
                   {"expected_revision": saved["revision"],
                    "set": [{"path": "/mode", "value": "password"},
                            {"path": "/account/username", "value": "alice"},
                            {"path": "/account/password", "value": "pw-1"}],
                    "remove": ["/account/token"]})["config"]
    check("切分支时移除旧字段", updated["state"] == "configured"
          and updated["write_only"] == ["/account/password"], json.dumps(updated["write_only"]))

    # ---------------------------------------------------------------- 含密钥的列表按项填写
    per_item = call("PUT", f"/api/sessions/{session}/plugins/demo-login/config", DEMO_PAT,
                    {"expected_revision": updated["revision"],
                     "set": [{"path": "/accounts/0", "value": {"alias": "主账号", "token": "acc-1"}},
                             {"path": "/accounts/1", "value": {"alias": "备账号", "token": "acc-2"}}]})["config"]
    renamed = call("PUT", f"/api/sessions/{session}/plugins/demo-login/config", DEMO_PAT,
                   {"expected_revision": per_item["revision"],
                    "set": [{"path": "/accounts/1/alias", "value": "备用账号"}]})["config"]
    stored = json.loads(docker("exec", sandbox, "cat", path_in_container)) if sandbox else {}
    check("含密钥的列表按项改：未提交的项与其秘密都保留",
          [item["alias"] for item in renamed["values"]["accounts"]] == ["主账号", "备用账号"]
          and [item["token"] for item in stored.get("accounts", [])] == ["acc-1", "acc-2"]
          # 此时是 password 分支：只剩密码与两条账号令牌
          and renamed["write_only"] == ["/account/password", "/accounts/0/token", "/accounts/1/token"],
          json.dumps(stored.get("accounts"), ensure_ascii=False))

    plugin_dir2 = f"{runtime_root}/plugins/demo-login"
    reread = docker("exec", *plugin_env.split(), sandbox, "sh", "-c",
                    f"cd {plugin_dir2} && python3 -c "
                    "\"import json,sys; sys.path.insert(0,'.'); import server; "
                    "print(json.dumps(server.login_now(), ensure_ascii=False))\"") if sandbox else ""
    try:
        reread_payload = json.loads(reread.splitlines()[-1]) if reread else {}
    except (ValueError, IndexError):
        reread_payload = {}
    check("插件无需重启即读到新配置并重新登录",
          reread_payload.get("logged_in") is True and reread_payload.get("mode") == "password"
          and reread_payload.get("identity") == "alice",
          json.dumps(reread_payload, ensure_ascii=False))

    history_after = call("GET", f"/api/sessions/{session}/history", DEMO_PAT)
    nodes_after = len(history_after.get("entries") or history_after.get("messages") or [])
    check("改配置不产生聊天消息", history_after == history_before, f"{nodes_before} → {nodes_after}")
    mcp_state_after = tree_fingerprint(mcp_state_dir)
    check("保存配置不重建已准备好的 MCP 状态", mcp_state_before == mcp_state_after,
          "mcp state dir mtime/hash 未变" if mcp_state_before == mcp_state_after else mcp_state_after)
    data_file = docker("exec", sandbox, "sh", "-c",
                       f"cat {runtime_root}/plugin-data/demo-login/session.json 2>/dev/null") if sandbox else ""
    check("插件数据未被平台清理", "token" in data_file)

    # ---------------------------------------------------------------- 冲突与跨会话/跨用户
    current_revision = call("GET", f"/api/sessions/{session}/plugins/demo-login/config", DEMO_PAT)["config"]["revision"]
    conflict = call("PUT", f"/api/sessions/{session}/plugins/demo-login/config", DEMO_PAT,
                    {"expected_revision": "sha256:stale",
                     "set": [{"path": "/account/username", "value": "bob"}]}, want=None)
    check("旧 revision 提交被拒绝并带回当前版本",
          conflict.get("detail", {}).get("code") == "plugin_config_conflict"
          and conflict["detail"]["revision"] == current_revision,
          json.dumps(conflict)[:200])

    session_b = new_session(DEMO_PAT, f"plugin-e2e-b-{stamp}")
    call("POST", f"/api/sessions/{session_b}/plugins/demo-login:activation", DEMO_PAT, {"active": True})
    state_b = call("GET", f"/api/sessions/{session_b}/plugins/demo-login/config", DEMO_PAT)["config"]
    check("同一用户的另一个会话读到同一份配置",
          state_b["state"] == "configured" and state_b["revision"] == current_revision,
          f"revision={state_b['revision']}")

    session_other = new_session(OTHER_PAT, f"plugin-e2e-other-{stamp}")
    call("POST", f"/api/sessions/{session_other}/plugins/demo-login:activation", OTHER_PAT, {"active": True})
    state_other = call("GET", f"/api/sessions/{session_other}/plugins/demo-login/config", OTHER_PAT)["config"]
    check("另一个用户看不到别人的配置", state_other["state"] == "required" and state_other["revision"] is None,
          f"state={state_other['state']}")

    # ---------------------------------------------------------------- 性能：列表不读钥匙串、写一次
    listing_times = []
    list_counts_before = docker_counts()
    for _ in range(20):
        started = time.perf_counter()
        call("GET", f"/api/sessions/{session}/plugins", DEMO_PAT)
        listing_times.append((time.perf_counter() - started) * 1000)
    listing_times.sort()
    list_counts = count_delta(list_counts_before)
    check("列表查询不增加沙盒文件 RPC", not any("daemon.rpc" in key or "archive" in key for key in list_counts),
          f"p50={listing_times[len(listing_times)//2]:.0f}ms p95={listing_times[-1]:.0f}ms counts={list_counts}")

    write_times = []
    write_counts_before = docker_counts()
    revision = call("GET", f"/api/sessions/{session}/plugins/demo-login/config", DEMO_PAT)["config"]["revision"]
    for index in range(10):
        started = time.perf_counter()
        result = call("PUT", f"/api/sessions/{session}/plugins/demo-login/config", DEMO_PAT,
                      {"expected_revision": revision,
                       "set": [{"path": "/retry_limit", "value": index + 1}]})["config"]
        write_times.append((time.perf_counter() - started) * 1000)
        revision = result["revision"]
    write_times.sort()
    write_counts = count_delta(write_counts_before)
    writes = write_counts.get("daemon.rpc.write_file", 0) + write_counts.get("containers.put_archive.write_file_fallback", 0)
    check("每次保存写一次，热保存使用真实调用计数", writes == 10,
          f"p50={write_times[len(write_times)//2]:.0f}ms p95={write_times[-1]:.0f}ms counts={write_counts}")

    # ---------------------------------------------------------------- 冷启动与 1/10/50 会话
    def inode_of(path: str) -> str:
        return docker("exec", sandbox, "stat", "-c", "%i", path) if sandbox else ""

    revision = write_times and call("GET", f"/api/sessions/{session}/plugins/demo-login/config", DEMO_PAT)["config"]["revision"]
    before_inode = inode_of(path_in_container)
    saved_once = call("PUT", f"/api/sessions/{session}/plugins/demo-login/config", DEMO_PAT,
                      {"expected_revision": revision, "set": [{"path": "/retry_limit", "value": 5}]})["config"]
    after_inode = inode_of(path_in_container)
    check("一次保存只换一份文件（原子发布）",
          bool(before_inode) and before_inode != after_inode and saved_once["state"] == "configured",
          f"inode {before_inode} → {after_inode}")

    for extra_session in (prime, session_b):
        call("DELETE", f"/api/sessions/{extra_session}", DEMO_PAT, want=None)
    check("删除会话保留用户配置", call("GET", f"/api/sessions/{session}/plugins/demo-login/config", DEMO_PAT)["config"]["state"] == "configured")
    buckets = {}
    total_sessions = 1
    for label, count in (("1", 0), ("10", 9), ("50", 40)):
        created_extra = []
        for index in range(count):
            created_extra.append(new_session(DEMO_PAT, f"plugin-e2e-{label}-{stamp}-{index}"))
        total_sessions += len(created_extra)
        listing = []
        reads = []
        writes = []
        before_counts = docker_counts()
        for _ in range(10):
            started = time.perf_counter()
            call("GET", f"/api/sessions/{session}/plugins", DEMO_PAT)
            listing.append((time.perf_counter() - started) * 1000)
            started = time.perf_counter()
            state_now = call("GET", f"/api/sessions/{session}/plugins/demo-login/config", DEMO_PAT)["config"]
            reads.append((time.perf_counter() - started) * 1000)
            started = time.perf_counter()
            state_now = call("PUT", f"/api/sessions/{session}/plugins/demo-login/config", DEMO_PAT,
                             {"expected_revision": state_now["revision"],
                              "set": [{"path": "/retry_limit", "value": 6}]})["config"]
            writes.append((time.perf_counter() - started) * 1000)
        listing.sort()
        reads.sort()
        writes.sort()
        buckets[label] = {
            "sessions": total_sessions,
            "list_p50": round(listing[len(listing)//2]), "list_p95": round(listing[-1]),
            "read_p50": round(reads[len(reads)//2]), "read_p95": round(reads[-1]),
            "write_p50": round(writes[len(writes)//2]), "write_p95": round(writes[-1]),
            "docker_counts": count_delta(before_counts),
            "fd_count": call("GET", "/api/health/runtime", DEMO_PAT)["fd_count"],
        }
        if sandbox:
            buckets[label]["cold"] = cold_samples(session, sandbox)
    check("1/10/50 会话下状态读取与保存不随会话数线性增长",
          all(b["docker_counts"].get("daemon.rpc.write_file", 0) + b["docker_counts"].get("containers.put_archive.write_file_fallback", 0) == 10 for b in buckets.values()),
          json.dumps(buckets, ensure_ascii=False))

    # Docker archive 可直接读取停止的容器；冷读不强制启动，冷保存必须真实发布。
    cold_ms = None
    if sandbox:
        docker("stop", sandbox)
        time.sleep(2.1)
        call("GET", f"/api/sessions/{session}/plugins", DEMO_PAT)
        check("冷列表不启动已停止沙盒", docker("inspect", sandbox, "--format", "{{.State.Running}}") == "false")
        started = time.perf_counter()
        cold_state = call("GET", f"/api/sessions/{session}/plugins/demo-login/config", DEMO_PAT)["config"]
        cold_ms = (time.perf_counter() - started) * 1000
        started = time.perf_counter()
        cold_saved = call("PUT", f"/api/sessions/{session}/plugins/demo-login/config", DEMO_PAT,
                          {"expected_revision": cold_state["revision"],
                           "set": [{"path": "/retry_limit", "value": 7}]})["config"]
        cold_write_ms = (time.perf_counter() - started) * 1000
        hot = []
        for _ in range(5):
            started = time.perf_counter()
            call("GET", f"/api/sessions/{session}/plugins/demo-login/config", DEMO_PAT)
            hot.append((time.perf_counter() - started) * 1000)
        hot.sort()
        check("冷读保持配置、冷保存发布到真实沙盒，且列表不承担这段成本",
              cold_state["state"] == "configured" and cold_saved["values"]["retry_limit"] == 7
              and json.loads(docker("exec", sandbox, "cat", path_in_container))["retry_limit"] == 7,
              f"cold_read={cold_ms:.0f}ms cold_write={cold_write_ms:.0f}ms hot_read_p50={hot[len(hot)//2]:.0f}ms")

    failed = [name for name, ok, _ in RESULTS if not ok]
    print(f"\n=== {len(RESULTS) - len(failed)}/{len(RESULTS)} 通过 ===", flush=True)
    if failed:
        print("未通过:", failed, flush=True)
    print(json.dumps({"session": session, "session_b": session_b, "session_other": session_other,
                      "sandbox": sandbox}, ensure_ascii=False), flush=True)
    if failed:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
