# PR2 技术设计 — BgBash 沙盒化 + 容器后台进程 supervisor

> **先读这个**：[why-supervisor.md](./why-supervisor.md) — 解释为什么需要 supervisor 脚本、为什么"让 LLM 自己重定向日志"不够。不熟悉 Linux 进程组 / pgid / docker exec detach 语义的读者建议先看。

## 范围

仅 PR2：修 Bug B-1。沙盒开启时 BgBash 在 **session 同一容器内**启动并完整接管生命周期；沙盒关闭时沿用宿主机 `BackgroundManager`。

不含：PR3 路径 facade、AST CI、`<workspace-info>` 约定、任务持久化。

## 架构概览

```
┌──────────────── Session 容器（与前台 Bash 共享，一 session 一 Docker 容器）───────────────┐
│                                                                                           │
│  /workspace          ← user_workspace bind mount                                          │
│  /var/blade/_supervisor.sh   ← bind-mount（ro）宿主 host/sandbox/_bg_supervisor.sh         │
│  /var/blade/bg/<id>/   ← bind-mount（rw）宿主 <session>/.agent/bg_logs/<id>/               │
│       pid, pgid, log, status.json                                                         │
│                                                                                           │
│  进程关系:                                                                                │
│    docker exec (detached) → _supervisor.sh start <id> <run_nonce> <cwd> <cmd>             │
│        └─ setsid → 子 shell (新 pgroup, pid==pgid) → sh -lc "<cmd>"                      │
│                                                                                           │
│    docker exec → bash _supervisor.sh stop <id>                                           │
│        └─ kill -TERM -- -<pgid>; sleep; kill -KILL -- -<pgid>                            │
└───────────────────────────────────────────────────────────────────────────────────────────┘
```

**核心约束**：BgBash 与前台 Bash 跑在同一 `DockerSandboxProvider` 创建的 `default` 容器内，依赖、`node_modules/`、`.venv/` 全部复用。不会为 bg 任务单开容器。

## Supervisor 脚本：`host/src/blade_agent/host/sandbox/_bg_supervisor.sh`

POSIX sh。**supervisor 是 status.json 的唯一写者**。两个子命令：`start`、`stop`。`status` 由 host 直接读日志卷文件实现。

### 参数契约（防注入）
所有参数以独立 argv 位置传入，脚本内 `"$1"`/`"$2"`/`"$3"`/`"$4"` 引用，**不拼 shell 片段、不 eval**：

```
_supervisor.sh start <bg_id> <run_nonce> <cwd> <cmd>   # 四个独立位置参数
_supervisor.sh stop  <bg_id>
```

**不对参数做 shell_quote**。docker-py `api.exec_create(cmd=[...])` 以 argv 形式传入，**不经 shell**，参数即内容。shell_quote 只在"需要拼成单段 shell 字符串"的场景才用，本方案全程避免该场景——消除 M-5 冲突。

`run_nonce`（host 侧生成，如 `uuid4().hex`）用于 ready 握手区分当前启动与历史残留（见 M-4 修复）。

### start 行为（detached exec 常驻）
Host 端 `api.exec_start(detach=True)` 启动 supervisor，supervisor 即长驻进程，**脚本内不再 `nohup &`**。启动是否成功由 host 通过 ready 握手判定。

脚本逻辑（argv：`start <bg_id> <run_nonce> <cwd> <cmd>`）：
1. `BG_DIR=/var/blade/bg/$1 && mkdir -p "$BG_DIR"`（host 已清空残留，见下）
2. **原子写** `status.json.v1`：
   ```json
   {"run_nonce":"<$2>","status":"starting","started_at":<ts>,"pid":null,"pgid":null,
    "exit_code":null,"ended_at":null,"log_path":"/workspace/.agent/bg_logs/<$1>/log"}
   ```
3. `cd -- "$3"`（cwd 为独立 argv，无 shell 注入面）
4. `setsid sh -lc "$4" >"$BG_DIR/log" 2>&1 &`（新 pgroup；`exec` 合并重定向，第一行即落盘）
5. 记录 `$!` 为 `USER_PID` == pgid（`setsid` 保证）；写 `pid`、`pgid` 文件；**原子更新** status.json 为 `status=running`
6. `wait $USER_PID` → 获得真实 exit_code
7. **原子写**终态 status.json：`exit_code`、`ended_at`、`status=done/failed`
8. `trap` best-effort 捕获 SIGTERM/SIGINT 写 `status=failed`；SIGKILL/OOM/容器 `rm -f` 下不触发 → host 侧纠偏（见容器生命周期章节）

### stop 行为
1. 读 `$BG_DIR/pgid`
2. `kill -TERM -- -$pgid`（整组 SIGTERM）
3. 轮询最多 5 秒；仍 `running` → `kill -KILL -- -$pgid`
4. **stop 脚本自身不写 status.json**。终态由 supervisor 的 `wait` 感知后写入。保证"supervisor 是 status.json 的唯一磁盘写者"。

### 原子写约定（修 B-1：supervisor 独占磁盘写）
脚本 helper：
```sh
_atomic_write_status() {
    tmp="$BG_DIR/status.json.tmp.$$"
    printf '%s' "$1" > "$tmp" && mv -f "$tmp" "$BG_DIR/status.json"
}
```

**不变式**：
- 磁盘上的 `status.json` 只由容器内 supervisor 写；host 端代码路径**只读**，永不写该文件。
- host 的"liveness 纠偏"**只在内存中 overlay**（见容器生命周期章节），磁盘永远是 supervisor 的最新真相。

### host 读取语义（修 B-1 读失败判据）
```python
def _read_status_with_retry(self, bg_id) -> dict | None:
    path = bg_dir / "status.json"
    for attempt in range(3):
        try:
            return json.loads(path.read_text())
        except FileNotFoundError:
            return None  # 文件尚未创建 —— 交给上层根据 ready 窗口判定
        except json.JSONDecodeError:
            if attempt == 2:
                return self._last_known_status.get(bg_id)  # 保留上一已知状态
            time.sleep(0.05)
```

"文件不存在"不直接等同 failed：
- 若还在 ready 窗口内（`now - started_at < READY_TIMEOUT`）→ 视为 `starting`
- 超出窗口仍不存在 → 视为 `failed`（supervisor 未启动）
- `run_nonce` 不匹配当前启动 → 视为上次遗留，等待新的写入覆盖

## Sandbox 协议扩展

### 新增 `protocol.py`
```python
class BackgroundProvider(Protocol):
    async def start_background(
        self, bg_id: str, command: str, *, cwd: str,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> None: ...

    async def stop_background(self, bg_id: str, *, sandbox_type: str = "default") -> None: ...

    async def read_background_status(self, bg_id: str) -> dict[str, Any]: ...

    async def read_background_log(self, bg_id: str, *, tail: int | None = None) -> str: ...
```

**理由**：与 `StreamingProvider`、`DepsInstallProvider` 相同的 capability 协议风格，`Sandbox` 包装层用 `isinstance` 判断并提供统一 API。

### `read_background_status()` 返回契约（修 m-8）

返回 dict 字段定义（对齐 supervisor 写入 + overlay 后）：
```python
{
    "run_nonce": str,             # 本次启动唯一标识
    "status": "starting"|"running"|"done"|"failed",
    "started_at": float,
    "ended_at": float | None,
    "pid": int | None,
    "pgid": int | None,
    "exit_code": int | None,
    "log_path": str,              # LLM 可见路径，如 "/workspace/.agent/bg_logs/bg-1/log"
    "extra": dict | None,         # overlay 附加信息，如 {"note":"container_gone"}
}
```

BgBash 工具在返回给 LLM 的结果里透传 `log_path`（前台 Bash 结果有 cwd，BgBash 结果增加 `log_path`），让 LLM 可直接用 Read 工具读取日志文件。

### `Sandbox` 包装层新增方法
```python
async def start_background(self, bg_id: str, command: str, *, cwd: str | None, ...) -> None
async def stop_background(self, bg_id: str) -> None
async def read_background_status(self, bg_id: str) -> dict[str, Any]
async def read_background_log(self, bg_id: str, *, tail: int | None = None) -> str
```

`cwd` 经 `normalize_path` 转为容器内 `/workspace/...`。

## DockerSandboxProvider 实现

### 容器创建变更（`_create_container`）
`volumes` 新增两条：
```python
volumes[str(supervisor_script_path)] = {"bind": "/var/blade/_supervisor.sh", "mode": "ro"}
volumes[str(bg_logs_dir)] = {"bind": "/var/blade/bg", "mode": "rw"}
```

- **`supervisor_script_path` 获取方式（修 B-2）**：不使用 `importlib.resources.files()` 返回的 `Traversable` 直接挂载。改为"首次需要时复制到一个宿主物理路径再挂载"：
  ```python
  # 包资源（host/pyproject.toml 声明为 package-data）
  src = Path(__file__).parent / "_bg_supervisor.sh"   # 开发 / wheel 安装都是真实文件
  # 若 src 不存在（PyArmor 等打包场景），fallback 到 importlib.resources.as_file()
  # with as_file(files("blade_agent.host.sandbox") / "_bg_supervisor.sh") as p: copy(p, ...)
  target = session_root / ".blade" / "supervisor" / "supervisor.sh"
  target.parent.mkdir(parents=True, exist_ok=True)
  if not target.exists() or target.read_bytes() != src.read_bytes():
      shutil.copy2(src, target)
      target.chmod(0o755)
  supervisor_script_path = target
  ```
- 这样确保拿到的是**稳定宿主物理路径**，兼容 editable install / wheel / PyArmor。
- `host/pyproject.toml` 配置 `[tool.hatch.build.targets.wheel.force-include]` 或 `[tool.hatch.build]` 确保 `.sh` 作为 package-data 发布。

### `start_background` 实现（含 run_nonce + ready 握手，修 M-4）
```python
async def start_background(self, bg_id, command, *, cwd, env, sandbox_type="default"):
    container = await self._ensure_container(sandbox_type)
    bg_dir = self._bg_logs_root / bg_id

    # 1. 启动前清空残留（防 M-4 旧文件误报）
    if bg_dir.exists():
        shutil.rmtree(bg_dir)
    bg_dir.mkdir(parents=True)

    # 2. 生成 run_nonce —— ready 握手与后续读取都以此校验
    run_nonce = uuid.uuid4().hex
    self._last_known_status[bg_id] = None

    # 3. docker exec 启动 supervisor（detached，cmd 以 argv 形式传入不经 shell）
    resp = await _to_thread(
        api.exec_create, container.id,
        cmd=["/var/blade/_supervisor.sh", "start", bg_id, run_nonce, cwd_in_container, command],
        environment=dict(env) if env else None,
    )
    await _to_thread(api.exec_start, unwrap_exec_id(resp), detach=True)

    # 4. Ready 握手：等 status.json 出现 + run_nonce 匹配 + pgid 文件出现
    deadline = time.monotonic() + 3.0
    while time.monotonic() < deadline:
        status = self._read_status_with_retry(bg_id)
        pgid_path = bg_dir / "pgid"
        if (status is not None
                and status.get("run_nonce") == run_nonce
                and status.get("status") in ("starting", "running")
                and pgid_path.exists()):
            self._last_known_status[bg_id] = status
            return
        await asyncio.sleep(0.05)
    raise SandboxCommError(
        f"supervisor 未在 3s 内就绪（bg_id={bg_id}, run_nonce={run_nonce}）；"
        "检查镜像是否含 setsid、挂载是否正确"
    )
```

**Ready 条件三项**：`status.json` 可解析 + `run_nonce` 匹配本次启动 + `pgid` 文件存在。防止旧 session 残留或同 bg_id 复用造成的假阳性。

### `stop_background`
```python
resp = await _to_thread(
    api.exec_create, container.id,
    cmd=["/var/blade/_supervisor.sh", "stop", bg_id],
)
await _to_thread(api.exec_start, unwrap_exec_id(resp), detach=False)  # 等返回
```

### 状态/日志读取（带重试，修 B-1）
host 侧直接读日志卷文件：
```python
def _read_status_with_retry(self, bg_id) -> dict[str, Any] | None:
    """返回解析后的 status dict；文件尚未创建返回 None。

    注意：
    - FileNotFoundError → 返回 None（可能在 ready 窗口内 supervisor 还没写）
    - JSONDecodeError → 重试 3 次、间隔 50ms；仍失败则返回 last_known（可能为 None）
    - 永不 raise，永不把"读失败"直接等同于任务失败
    """
    path = self._bg_logs_root / bg_id / "status.json"
    for attempt in range(3):
        try:
            return json.loads(path.read_text())
        except FileNotFoundError:
            return None
        except json.JSONDecodeError:
            if attempt == 2:
                return self._last_known_status.get(bg_id)
            time.sleep(0.05)
    return None
```

**Tracker 层对 None 的解释**（与前文 B-1 判据一致）：
- `now - start_time < READY_TIMEOUT` → 视为 `starting`
- 超窗口 → 视为 `failed`（supervisor 未启动 / 异常丢失）
- `run_nonce` 不匹配 → 视为上次遗留

磁盘永远由 supervisor 独占写入；上述判定全部发生在 tracker 内存。

## LocalSandboxProvider

非 Docker 的本地沙盒（开发/测试模式）。为保持单一后端路径一致性，也实现 `BackgroundProvider`，用宿主 `BackgroundManager` 承载。内部 pgroup 处理可选。这块**PR2 先实现最薄的一层**：直接委托到一个内部 `BackgroundManager` 实例，`bg_id` → `task_id` 一一映射，签名对齐即可。

## BackgroundManager 改造

现有 `BackgroundManager` 保留，它专门服务"沙盒关闭"分支。不改动其核心逻辑，仅：
- `run()` 的 `cwd` 参数语义保持宿主绝对路径（由上层传入 `user_workspace`）
- 其他 API 不变

## SessionManager 扩展

新增：
```python
def bg_logs_dir(self, id: str) -> Path:
    return self.agent_meta_dir(id) / "bg_logs"
```

`create_session` 中新建该目录（若 agent_meta_dir 创建时已递归建好，这里只确保存在）。

> 注：此路径在 `user_workspace/.agent/` 下，agent 通过 Read 工具技术上可达。选择此方案是为了与 issue 原设计对齐，并让 agent 能在需要时直接读 bg 日志文件进行排障。`.blade/bg_logs` 留作后续调整点。

## LocalExecutionRuntime.run_background 分派

```python
async def run_background(self, command, *, cwd, task_id, description, on_complete):
    if self._sandbox_enabled and self._sandbox is not None:
        bg_id = task_id or self._bg_counter.next()
        cwd_container = self._sandbox.normalize_path(cwd) if cwd else "."
        await self._sandbox.start_background(bg_id, command, cwd=cwd_container, env=...)
        self._sandbox_bg_tracker.register(bg_id, command, description, on_complete)
        # 后台 asyncio.Task 轮询 status.json，变为 done/failed 时触发 on_complete
        return bg_id
    else:
        return await self._bg_manager.run(command, cwd=cwd or str(self._user_workspace),
                                           task_id=task_id, description=description,
                                           on_complete=on_complete)
```

新增 `SandboxBgTracker`（薄状态机）：
- 维护 `{bg_id: metadata}`
- 后台 `asyncio.Task` 定期（1s）读取 `read_background_status(bg_id)`，首次看到 `status ∈ {done, failed}` 时 emit on_complete 并停止轮询
- 支持 `drain_completed`、`get_status`、`get_output`、`list_tasks`、`stop`、`stop_all`，与 `BackgroundManager` 同签名

**注意**：轮询是可接受的——bg 任务完成事件本就属于"用户主动查询"场景，1s 轮询对容器负担可忽略。

## BgBash 工具层改动

`host/tool_host/bash.py`：
- `run_background` 路径不感知底层（沙盒 vs 宿主），因为 `ExecutionRuntime` 已分派
- `display_cwd` 与前台 Bash 统一（PR1 已处理）
- `get_status` / `get_output` / `stop` 工具调用透传到 `self._command_runner`，后者转发到运行时，运行时根据 bg_id 的来源分派到 `SandboxBgTracker` 或 `BackgroundManager`

### bg_id 命名空间
两种后端共享同一计数器 `bg-1/bg-2/...`，由运行时维护。运行时记录 `bg_id → backend` 映射，避免冲突。

## 容器生命周期与残留清理（修 M-3 / M-6）

### 语义修正
- supervisor trap 是 **best-effort**：SIGKILL / 容器 OOM / `docker rm -f` / daemon 崩溃下不会触发。
- 不依赖 trap 保证终态。由 **host 侧"内存 overlay"纠偏**兜底；磁盘上的 `status.json` 永远由 supervisor 独占写入。

### 内存 Overlay 纠偏（修 B-1 + M-3）

`SandboxBgTracker.get_status(bg_id)` 流程：
```
disk = _read_status_with_retry(bg_id)        # 可能为 None（文件尚未创建）

# 0. 磁盘尚未创建：按 ready 窗口判定
if disk is None:
    if time.time() - start_time[bg_id] < READY_TIMEOUT:
        return {"run_nonce": expected_nonce[bg_id], "status": "starting",
                "started_at": start_time[bg_id], "pid": None, "pgid": None,
                "exit_code": None, "ended_at": None,
                "log_path": log_path_for(bg_id), "extra": None}
    # 超出窗口仍无文件 → supervisor 未启动 / 异常丢失
    return _overlay_failed(bg_id, note="supervisor_missing")

# 0.1 run_nonce 不匹配当前启动 → 上次遗留，等新写入
if disk.get("run_nonce") != expected_nonce[bg_id]:
    return {..., "status": "starting", ...}

# 1. 磁盘状态已终结（done/failed）→ 直接返回，不做任何覆盖
if disk["status"] in ("done", "failed"):
    return disk

# 2. 磁盘状态仍 running/starting → 做存活性判定，仅内存 overlay
if _container_alive(bg_id) and _pgroup_alive(bg_id):
    return disk   # 真的在跑

# 3. 容器或进程组消失 → 内存 overlay 为 failed（不写磁盘）
return {
    **disk,
    "status": "failed",
    "exit_code": -1,
    "ended_at": time.time(),
    "extra": {"note": "container_gone" if not _container_alive(bg_id) else "pgroup_lost"},
}
```
`_overlay_failed` 构造同结构 dict（字段齐全，含 `log_path`），只改 `status/exit_code/ended_at/extra`。

**关键点**：
- overlay 不触碰 `status.json` 文件，单写者不变式始终成立
- `_pgroup_alive` 通过 `docker exec kill -0 -- -$pgid` 实现
- 若存活检查本身失败（container 已不可访问）→ 视为容器已死
- supervisor 的自然 `wait` 写入与 overlay 不竞争：supervisor 一旦写入终态，overlay 分支 (1) 即短路

### `Sandbox.stop()` 兜底（修 M-6）
- 先停容器
- 所有未完成 bg_id 的终态**留给读时 overlay 解决**，stop 本身不写磁盘
- 状态查询方在 stop 之后看到的就是 "container_gone" overlay，不会覆盖真实终态（因磁盘若已有终态，overlay 分支 (1) 短路）

### 宿主侧日志保留
宿主 `<session>/.agent/bg_logs/<id>/` 在容器移除后仍保留，便于事后排障。清理策略：session 删除时由 SessionManager 一并清理（沿用现有 session 目录清理逻辑）。

## 错误处理（D-10）

1. Docker daemon 不可用 / 容器创建失败 → `SandboxCreateError` / `SandboxCommError` 原样抛出，BgBash 返回 JSON 错误，LLM 知晓。
2. `start_background` 内部 `docker exec` 失败 → 同样错误外抛，不静默回退到宿主。
3. 状态轮询读 `status.json` 的判据见前文"host 读取语义"：文件不存在不直接等同 failed；只有"超出 ready 窗口仍无文件"或"容器不可达"才在 tracker 内存 overlay 为 failed。

## 测试策略

### 单元（不需 Docker）
- `tests/test_bg_supervisor_script.py`：对脚本做 shellcheck（CI 步骤）；**pgroup/setsid 行为测试仅在 Linux 运行**（`@pytest.mark.skipif(sys.platform != "linux")`）；macOS 上只做语法与路径参数传递的 dry-run 测试，避免平台差异噪音
- `tests/test_sandbox_bg_tracker.py`：mock Sandbox，验证 tracker 轮询 → on_complete → drain 流程，含 liveness 纠偏场景
- `tests/test_bg_status_atomic.py`：验证 supervisor tmp+rename 在并发读写下无半写；host 读重试逻辑

### 集成（需 Docker，`@pytest.mark.requires_docker`）
新建 `tests/test_bgbash_sandbox.py`：
1. **基础**：启动 `sh -c 'echo hi; sleep 1'` → 1.5s 后 status=done, exit_code=0, log 含 "hi"
2. **整组 kill**：启动 `sh -c 'sleep 300 & sleep 400 & wait'` → `stop` 后 `docker exec <cid> pgrep sleep` 空
3. **端口释放**：启动 `python -m http.server 8765` → 100ms 后容器内 `ss -ltn | grep 8765` 命中 → stop → 100ms 后不命中
4. **失败命令**：启动 `false` → status=failed, exit_code=1
5. **容器内隔离**：宿主 `ps aux | grep sleep` 不命中 bg 启动的 sleep（对比 PR1 之前的行为）
6. **日志可读**：`get_output` 返回完整合并日志

### 既有测试适配
- `tests/test_bash_background*.py`（若存在）：非沙盒模式保持通过
- `tests/test_sandbox_docker_provider.py`：新增 `/var/blade/_supervisor.sh`、`/var/blade/bg` 两条挂载的断言

## Mermaid 流程

```mermaid
sequenceDiagram
    participant LLM
    participant Bash as BgBash tool
    participant RT as LocalExecutionRuntime
    participant SB as Sandbox
    participant DK as Docker
    participant SUP as container supervisor.sh
    LLM->>Bash: run_background(cmd)
    Bash->>RT: run_background
    alt sandbox enabled
        RT->>SB: start_background(bg_id, cmd)
        SB->>DK: exec_create(bash /var/blade/_supervisor.sh start ...)
        DK->>SUP: exec supervisor (detached); supervisor setsid+fork+wait
        SUP-->>DK: 立即返回
        DK-->>SB: exec_id
        SB-->>RT: ok
        RT->>RT: 起轮询 task
        loop 每秒
            RT->>SB: read_background_status(bg_id)
            SB-->>RT: {status}
        end
        Note over RT: status done/failed → on_complete
    else sandbox disabled
        RT->>RT: BackgroundManager.run(...)
    end
    Bash-->>LLM: bg_id
```

## 影响文件

### 新增
- `host/src/blade_agent/host/sandbox/_bg_supervisor.sh`（shell 脚本，不计入 900 行限制）
- `host/src/blade_agent/host/execution/sandbox_bg.py`（`SandboxBgTracker`）
- `tests/test_bg_supervisor_script.py`
- `tests/test_sandbox_bg_tracker.py`
- `tests/test_bgbash_sandbox.py`（集成）

### 修改
- `host/src/blade_agent/host/sandbox/protocol.py`（新增 `BackgroundProvider` 协议）
- `host/src/blade_agent/host/sandbox/sandbox.py`（包装层新增 4 个方法）
- `host/src/blade_agent/host/sandbox/docker.py`（实现 `BackgroundProvider` + 卷挂载）
- `host/src/blade_agent/host/sandbox/local.py`（实现 `BackgroundProvider`，委托 BackgroundManager）
- `host/src/blade_agent/host/execution/local.py`（`run_background` 分派）
- `host/src/blade_agent/host/execution/session_runtime.py`（透传参数）
- `host/src/blade_agent/host/sessions/manager.py`（新增 `bg_logs_dir`）
- `host/src/blade_agent/host/tool_host/bash.py`（必要时微调 display）
- `host/src/blade_agent/host/engine.py`（装配时把 bg_logs_dir 传给 Sandbox provider）
- `pyproject.toml`（`package-data` 包含 `_bg_supervisor.sh`）

预估 9~11 个文件（含测试）。

## 路径对模型视图（m-8）

- **LLM 可见日志路径**：`/workspace/.agent/bg_logs/<bg_id>/log`（`user_workspace/.agent/bg_logs/<bg_id>/log` 在宿主）。LLM 可通过 Read 工具直接读取。
- `/var/blade/bg` 是容器内部挂载点，是实现细节，不暴露给 LLM。
- `/var/blade/_supervisor.sh` 不对 LLM 文档化，仅供实现使用。
- 提示词中不主动提及 `bg_logs` 路径；LLM 在需要时可通过 BgBash 的 `get_output` 工具读日志，或由 status 返回的 `log_path` 字段指引。

## 安全

1. supervisor 脚本 bind-mount **只读**，agent 通过 Bash 无法修改。
2. 日志卷只在当前 session 容器挂载，不跨 session。
3. **命令参数化而非拼接**：docker-py `cmd=list` 以 argv 传入，supervisor 内 `cd -- "$3"` + `sh -lc "$4"`（`$1` = bg_id, `$2` = run_nonce），无 shell 拼接 → 无注入面（修 M-5）。
4. `bg_id` 由运行时生成（非用户可控），避免路径穿越。
5. `cwd` 参数由上层 `Sandbox.normalize_path()` 校验在 `user_workspace` 内。

## 行数守则
所有新/改 `.py` 文件 < 900 行。supervisor 脚本体积预计 < 100 行。
