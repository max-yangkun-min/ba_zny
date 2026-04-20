# PR2 实施计划

按垂直切片拆 5 个任务。每个任务独立可验证，完成后原子 commit。

---

- [ ] 1. Supervisor 脚本资产 + 包数据声明
  - **文件**:
    - `host/src/blade_agent/host/sandbox/_bg_supervisor.sh`（新增）
    - `host/pyproject.toml`（声明 package-data）
    - `tests/test_bg_supervisor_script.py`（新增）
  - **做什么**:
    - 写 supervisor 脚本：实现 `start/stop` 两个子命令，满足 design 中"独占磁盘写、tmp+rename 原子写、setsid 新 pgroup、wait + trap"全部要求
    - 参数契约：`start <bg_id> <run_nonce> <cwd> <cmd>` / `stop <bg_id>`
    - status.json 字段齐全（含 `run_nonce` / `log_path`）
    - pyproject 配置 package-data 让 `.sh` 随 wheel 发布
    - 单元测试：Linux 下实际 bash 执行验证 pgroup/tmp+rename/ready 字段；macOS 仅 dry-run 语法检查
  - **完成标准**:
    - `bash _bg_supervisor.sh start bg-1 nonce1 /tmp 'echo hi'` → /tmp/bg/bg-1/status.json 有效，exit_code 最终为 0
    - shellcheck 通过（CI 可加，PR2 不强制）
    - `tests/test_bg_supervisor_script.py` 在 Linux CI 通过；macOS 降级跳过
  - **关联决策**: D-02, D-04

- [ ] 2. Sandbox BackgroundProvider 协议 + DockerSandboxProvider 实现
  - **文件**:
    - `host/src/blade_agent/host/sandbox/protocol.py`（新增 `BackgroundProvider` Protocol）
    - `host/src/blade_agent/host/sandbox/sandbox.py`（包装层新增 4 方法 + `isinstance` 分派）
    - `host/src/blade_agent/host/sandbox/docker.py`（实现 + 卷挂载 + 脚本部署）
    - `host/src/blade_agent/host/sessions/manager.py`（新增 `bg_logs_dir`）
    - `host/src/blade_agent/host/engine.py`（构造 Sandbox 时传入 bg_logs_dir）
    - 既有 `tests/test_sandbox_docker_provider.py` 适配（新增挂载断言）
    - `tests/test_bgbash_sandbox.py`（新增集成测试，requires_docker）
  - **做什么**:
    - 按 design 的"Sandbox 协议扩展" + "DockerSandboxProvider 实现"章节落地
    - supervisor 脚本部署：`session_root/.blade/supervisor/supervisor.sh` 先 copy 后 bind-mount
    - 容器新增两条挂载：`/var/blade/_supervisor.sh`（ro）、`/var/blade/bg`（rw → `<session>/.agent/bg_logs`）
    - SessionManager 新增 `bg_logs_dir(id)` 并在 create_session 中创建
    - Docker provider 实现 `start_background`（含 ready 握手）、`stop_background`、`read_background_status`（带重试 + None 语义）、`read_background_log`
    - LocalSandboxProvider 薄实现 `BackgroundProvider`（直接 raise NotImplementedError 或委托到简化版，具体看任务 4 决定）
    - 集成测试：基础启动/自然结束/失败命令/整组 kill/端口释放/宿主看不见（全部 Docker 依赖，`@pytest.mark.requires_docker`）
  - **完成标准**:
    - 沙盒开启下 `start_background('sleep 3')` → ready 握手在 3s 内通过；3s 后 status=done
    - `sleep 300 & sleep 400 & wait` stop 后整组被杀
    - `python -m http.server 8765` stop 后端口立即释放
    - 宿主 `ps` 看不到 sleep
    - 现有沙盒测试仍通过
  - **关联决策**: D-01, D-03, D-04, D-05, D-07, D-10

- [ ] 3. LocalSandboxProvider 的 BackgroundProvider 对齐
  - **文件**:
    - `host/src/blade_agent/host/sandbox/local.py`
    - `tests/test_sandbox_local_background.py`（新增）
  - **做什么**:
    - LocalSandbox 也实现 `BackgroundProvider`，以薄委托方式挂到一个内部 `BackgroundManager`（或保持 not-supported 让 runtime 分派到宿主 BackgroundManager；二选一，实施前确认 runtime 的分派形态再定）
    - 若选委托方案：保持 API 与 Docker 一致（start_background/stop_background/read_status/read_log），`bg_id → BackgroundManager.task_id` 一一映射
    - status dict 字段与 Docker 对齐（含 `log_path` 指向 user_workspace 下的宿主绝对路径）
  - **完成标准**:
    - LocalSandbox 下 bg 流程可跑通
    - 测试验证 start/stop/status/log 四个操作与 Docker 表现一致（字段齐全、log_path 合理）
  - **关联决策**: D-06, D-08

- [ ] 4. ExecutionRuntime 分派 + SandboxBgTracker
  - **文件**:
    - `host/src/blade_agent/host/execution/sandbox_bg.py`（新增 `SandboxBgTracker`）
    - `host/src/blade_agent/host/execution/local.py`（`run_background` 分派 + 注入 tracker）
    - `host/src/blade_agent/host/execution/session_runtime.py`（透传参数）
    - `host/src/blade_agent/host/execution/background.py`（仅非沙盒路径使用，cwd 语义对齐 user_workspace）
    - `tests/test_sandbox_bg_tracker.py`（新增）
  - **做什么**:
    - 实现 `SandboxBgTracker`：
      - 维护 `{bg_id: metadata}` + `_last_known_status`
      - 后台 asyncio.Task 轮询（1s）`read_background_status`
      - 首次看到终态 → 触发 on_complete + 停止轮询
      - `get_status` 按 design "内存 Overlay 纠偏"流程：None / run_nonce 不匹配 / 活/死 四分支
      - `drain_completed`、`list_tasks`、`stop`、`stop_all` 与 `BackgroundManager` 同签名
    - `LocalExecutionRuntime.run_background` 根据 `sandbox_enabled` 分派：沙盒走 `Sandbox.start_background` + `SandboxBgTracker.register`，非沙盒走 `BackgroundManager.run`
    - bg_id 命名空间统一：`bg-1, bg-2, ...`，runtime 维护 `bg_id → backend` 映射
    - 非沙盒路径 cwd 默认 `user_workspace`（对齐 PR1）
  - **完成标准**:
    - `tests/test_sandbox_bg_tracker.py`（mock Sandbox）：覆盖 ready 窗口 / run_nonce 失配 / 容器消失三种 overlay 场景
    - 集成路径：非沙盒回归测试仍通过；沙盒场景 on_complete 正常触发
  - **关联决策**: D-06, D-08, D-09

- [ ] 5. BgBash 工具层显示 + log_path 透传 + CI 行数
  - **文件**:
    - `host/src/blade_agent/host/tool_host/bash.py`
    - `tests/test_bash_tool_bgpath.py`（新增或并入既有 bg 测试文件）
  - **做什么**:
    - BgBash 返回 payload 增加 `log_path` 字段（从 runtime/tracker 透传 Docker/Local 两路径）
    - `cwd` display 对齐前台 Bash（沙盒 `/workspace/...`，非沙盒宿主绝对路径）
    - `get_status` / `get_output` / `stop` 的透传不感知后端（分派在 runtime）
    - 确保无文件超 900 行（CI 行数检查）
  - **完成标准**:
    - BgBash 结果 JSON 含 `log_path`，LLM 可直接 Read
    - `uv run pytest` 全部通过
    - `uv run ruff check core/src/ host/src/ tui/src/ server/src/ tests/` 通过
  - **关联决策**: D-04

---

## 验证

每任务完成后：
```bash
uv run ruff check core/src/ host/src/ tui/src/ server/src/ tests/
uv run pytest tests/<新/改测试文件>
```

全部完成后：
```bash
uv run pytest
```

## Commit 风格
- `feat(sandbox): 新增 bg supervisor 脚本与包资产声明`
- `feat(sandbox): DockerSandboxProvider 支持容器内 BgBash（修 B-1）`
- `feat(sandbox): LocalSandboxProvider 对齐 BackgroundProvider 接口`
- `feat(execution): SandboxBgTracker + run_background 分派`
- `feat(bash): BgBash 返回 log_path 字段 + 展示对齐`
