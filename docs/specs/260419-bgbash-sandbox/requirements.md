# PR2 需求文档 — BgBash 沙盒化 + 容器后台进程 supervisor

## 简介

Blade Agent 的 `BgBash` 工具用于运行 `npm run dev`、`python -m http.server` 等长跑后台进程。当前实现无论沙盒开关都调用 `asyncio.create_subprocess_shell` **在宿主机**起进程，但提示词告诉 LLM "Bash 命令在 Docker 沙盒内执行"，且结果中将 cwd 显示为 `/workspace/...`，语义与实际执行位置严重不一致（Bug B-1）。隔离假设被打破，用户以为后台进程跑在容器里，实际跑在宿主机上。

本 PR 对应 `docs/specs/260419-cwd-refactor/` 中的 PR2，专门修复 B-1：沙盒开启时 BgBash 必须在容器内执行，整组可杀、退出码可读、日志可见；沙盒关闭时宿主机语义保持不变。

前置依赖 PR1（Session 三层目录布局，已合并 #498），本 PR 复用其新目录结构挂载后台日志卷。

## 根因

- `host/tool_host/bash.py` BgBash 调 `CommandRunner.run_background()`
- `host/execution/session_runtime.py` 转发到 `LocalExecutionRuntime.run_background()`
- `host/execution/local.py` 调 `BackgroundManager.run()`
- `host/execution/background.py` 直接 `asyncio.create_subprocess_shell(..., cwd=host_path)` —— **完全没有经过 Sandbox 层**

## 关键决策

- **D-01**：沙盒开启时，后台进程必须在容器内通过 `docker exec` 启动，整个生命周期由容器内 supervisor 脚本管理，host 侧只通过 `docker exec` 查状态、杀进程、读日志。
- **D-02**：**supervisor 脚本方案**（不用 nohup、不用 `docker exec -d`）。`setsid` 创建新进程组 → supervisor 同步写 `pid`、`pgid`、`log`、`status.json` 四个文件 → 用 `wait` + trap 处理 reap。理由：nohup 只忽略 SIGHUP 不新建 pgroup，用户命令再 fork 时 kill 不干净；`docker exec -d` 无法采集 stdout/exit_code。
- **D-03**：**stop 语义：整组回收**。`docker exec <cid> kill -TERM -- -<pgid>`，5 秒超时后 `kill -KILL -- -<pgid>`。确保用户命令内部 fork 的子进程全部被杀。
- **D-04**：supervisor 脚本通过 **bind-mount 固定路径** `/var/blade/_supervisor.sh`（只读）分发到容器。容器启动时一次完成，`docker exec` 直接调用；不走 `docker cp`，容器内不留可写副本。
- **D-05**：后台日志卷按 session 挂载：宿主 `<session_root>/.agent/bg_logs/` → 容器 `/var/blade/bg/`。**注意**：PR1 已将 `.agent/` 置于 `user_workspace/` 内，因此该路径对 agent 可见（agent 能通过 Read 读到自己启动的 bg 日志）；若要严格隔离，可改为 `.blade/bg_logs/`。本决策在 design 阶段最终定稿。
- **D-06**：**沙盒关闭时保持现状**——仍用 `BackgroundManager` 宿主机 `asyncio.subprocess`，不引入 pgid，cwd 对齐到 `user_workspace`。保证 Windows/无 Docker 环境正常工作。
- **D-07**：新增 `Sandbox.execute_background(...)` 接口，封装 "启动 supervisor → 返回 bg_id"。前台 `execute()` 不变。
- **D-08**：`BackgroundManager` 抽象为支持两种后端：宿主机进程（现状）与沙盒后端（通过 Sandbox 接口操作）。`run_background()` 根据 sandbox 是否启用选择后端。
- **D-09**：`BgBash` 工具结果展示的 cwd 与前台 Bash 保持一致：沙盒时 `/workspace/...`，非沙盒时 `user_workspace` 下的宿主绝对路径。
- **D-10**：Docker 不可用或 supervisor 启动失败时，**不静默降级**到宿主机执行——返回明确的错误让 LLM 知晓，避免重现 B-1 的"提示词与实际不一致"问题。

## 需求

### 需求 1 — 沙盒后台进程在容器内执行

**用户故事**：作为 Agent 用户，当沙盒开启时，我希望后台命令真正在容器内运行，以便与前台 Bash 具有相同的隔离边界。

#### 验收标准

1. 当沙盒开启时，BgBash 启动 `sleep 300` 后，宿主机 `ps aux | grep sleep` 看不到该进程；容器内 `docker exec <cid> ps` 可见。
2. 当沙盒开启时，BgBash 启动的进程工作目录为 `/workspace`（即 `user_workspace` 的容器视图）。
3. 当沙盒开启且 supervisor 启动失败（如容器已停止、docker exec 返回非零）时，系统抛出明确错误，不得回退到宿主机执行。
4. 当沙盒关闭时，BgBash 在宿主机以 `user_workspace` 为 cwd 启动，行为与 PR1 一致。

### 需求 2 — 整组停止语义

**用户故事**：作为 Agent 用户，当我停止一个启动了子进程的后台命令时，我希望所有子进程都被干净地终止。

#### 验收标准

1. 沙盒开启下，BgBash 启动 `sh -c 'sleep 300 & sleep 400 & wait'` 后调用 stop，5 秒内两个 sleep 进程应全部消失（`docker exec <cid> pgrep sleep` 返回空）。
2. 沙盒开启下，BgBash 启动 `python -m http.server 8000` 后 stop，容器内 8000 端口立即释放（`docker exec <cid> ss -ltn` 不含 8000）。
3. stop 首先发送 SIGTERM；5 秒内进程组未退出，发送 SIGKILL。
4. stop 返回后，`status.json` 的 `exit_code` 字段有明确值（SIGTERM 导致为 143 或负值，SIGKILL 为 137 或 -9）。

### 需求 3 — 状态、退出码、日志可见

**用户故事**：作为 Agent 用户，我希望能查询后台任务的运行状态、退出码和日志，与前台 Bash 有一致体验。

#### 验收标准

1. 任务启动后，`get_status(id)` 返回 `status=running`，`exit_code=None`，`elapsed_seconds` 单调递增。
2. 任务自然结束后，`get_status(id)` 返回 `status=done` 或 `failed`，`exit_code` 为真实退出码（通过容器内 `wait` 捕获）。
3. `get_output(id)` 返回容器内进程 stdout+stderr 合并的日志内容（通过日志卷读取）。
4. 日志从进程启动起就写入（supervisor 用 `exec >log 2>&1` 重定向），非缓冲等进程结束后才落盘。
5. BgBash 工具返回的 cwd 显示与前台 Bash 一致（沙盒时 `/workspace/...`，非沙盒时宿主绝对路径）。

### 需求 4 — Supervisor 脚本分发与卷挂载

#### 验收标准

1. Docker 容器启动时，supervisor 脚本 bind-mount 到 `/var/blade/_supervisor.sh`，权限只读。
2. 容器内 `ls -l /var/blade/_supervisor.sh` 可见，`cat` 内容与宿主仓库源文件一致。
3. 每个 session 的容器将 `<session_root>/.agent/bg_logs/`（或 design 阶段最终确定的路径）挂载到 `/var/blade/bg/`。
4. 新建 session 时自动创建宿主侧 bg 日志目录。
5. 容器停止时，日志文件仍保留在宿主侧（便于事后查看）。

### 需求 5 — 非沙盒模式保持现状

#### 验收标准

1. 沙盒关闭时，BgBash 仍走 `BackgroundManager` 宿主机路径。
2. cwd 传入 `user_workspace`（与 PR1 对齐），不再出现 `/workspace/...` 假展示。
3. 现有非沙盒相关测试 `tests/test_background_manager.py`（若存在）无需逻辑修改即可通过。

### 需求 6 — 架构契合

#### 验收标准

1. `Sandbox` 新增 `execute_background(...)`、`stop_background(...)`、`get_background_status(...)`、`read_background_log(...)` 方法（具体签名在 design 定稿）。
2. `SandboxProvider`（docker / local）实现对应底层操作；`LocalSandboxProvider` 无沙盒隔离需求时可选择共享宿主机 `BackgroundManager` 或自行实现。
3. `LocalExecutionRuntime.run_background()` 根据 sandbox 是否启用分派。
4. 容器内 supervisor 脚本作为资产文件纳入源码树：`host/src/blade_agent/host/sandbox/_bg_supervisor.sh`，CI 行数检查不适用（shell 文件）。

### 需求 7 — 集成测试覆盖

#### 验收标准

1. `tests/test_bgbash_sandbox.py`：启动 → 查状态 → 自然结束 → 查退出码 → 读日志，全流程在 Docker 沙盒下通过。
2. 整组 kill 测试：`sleep 300 & sleep 400` 后 stop，容器内无残留 sleep。
3. 端口释放测试：`python -m http.server 8000` 启动后 stop，端口立即释放。
4. Docker 不可用时测试跳过（标记 `@pytest.mark.requires_docker`），不破坏 CI。
5. 非沙盒模式现有 bg 测试保持通过。

## 不在 PR2 范围

- 路径处理 facade（PR3）
- AST CI 防护（PR3）
- `<workspace-info>` 绝对路径约定（PR3）
- 后台任务持久化（容器重启后恢复任务）——暂不支持
- Windows 容器支持
