# PR Review Final

## 结论

结论：通过

本轮硬审发现 2 个需要修复的问题，均已修复并单独提交：

- `c063bcd0` `fix(sandbox): 校验 bg_id 防止后台目录路径穿越`
- `4ae09f00` `fix(execution): 避免后台任务 id 跨 session 串线`

其余检查点未发现 blocker / major 级问题。另有 1 个低概率边界风险保留为观察项，不阻塞合并。

## 逐项结论

### 1. `status.json` 的 supervisor 独占磁盘写

- 严重程度：无问题
- 位置：
  - `host/src/blade_agent/host/sandbox/_bg_supervisor.sh:30-58`
  - `host/src/blade_agent/host/sandbox/docker_bg.py:223-258`
- 结论：
  - 磁盘上的 `status.json` 只在 supervisor 脚本里通过 `atomic_write_status()` 写入。
  - host 侧代码只有读路径，没有任何 Python 代码向 `status.json` 回写。
  - `stop` 子命令也只发信号，不写状态文件；终态仍由 `wait` 后的 supervisor 写回。
- 是否已修：不需要

### 2. `run_nonce + ready` 握手是否防旧残留误报成功

- 严重程度：无问题
- 位置：
  - `host/src/blade_agent/host/sandbox/docker_bg.py:147-201`
- 结论：
  - 启动前会清空旧 `bg_dir`。
  - host 侧在 ready 窗口内同时校验 `status.json` 可读、`run_nonce` 匹配、`pgid` 文件存在。
  - 这足以防止“旧残留 status.json / pgid 被误判为本次成功启动”。
- 是否已修：不需要

### 3. docker-py `cmd=[...list]` 是否仍会被某层重新拼成 shell 字符串

- 严重程度：无问题
- 位置：
  - 本仓代码：`host/src/blade_agent/host/sandbox/docker_bg.py:169-181`, `213-219`
  - 本地 docker SDK 源码核对：
    - `docker.api.exec_api.ExecApiMixin.exec_create()`
    - `docker.models.containers.Container.exec_run()`
- 结论：
  - docker SDK 只有在 `cmd` 是 `str` 时才会调用 `shlex.split`。
  - 当前实现传的是 `list[str]`，最终进入 Docker API 的是 JSON `Cmd` 数组，不会被 SDK 重新拼成 shell 命令。
  - 真正进入 shell 的只有 supervisor 内部显式调用的 `sh -c "$USER_CMD"`，那是业务需要，不是 Docker SDK 额外包装。
- 是否已修：不需要

### 4. `shutil.rmtree(bg_dir)` 清理前未校验 `bg_id`

- 严重程度：major
- 位置：
  - 修复前：`host/src/blade_agent/host/sandbox/docker_bg.py`, `host/src/blade_agent/host/sandbox/local.py`
  - 修复后：
    - `host/src/blade_agent/host/sandbox/_background_ids.py:1-20`
    - `host/src/blade_agent/host/sandbox/docker_bg.py:17,56-69,157-160`
    - `host/src/blade_agent/host/sandbox/local.py:274-279,375-379`
    - 测试：`tests/test_sandbox_docker_provider.py:238-250`, `tests/test_sandbox_local_background.py:158-163`
- 问题：
  - 修复前 `bg_id` 可直接参与路径拼接并进入 `rmtree()`。
  - 如果未来有调用方错误传入 `../...` 形式的 id，会把删除/读写范围带出 `bg_logs_root`，属于路径穿越风险。
- 修复方案：
  - 新增统一校验：只允许 `[A-Za-z0-9][A-Za-z0-9._-]*`。
  - 所有由 `bg_id` 派生目录/文件路径的入口统一走 `background_dir()`。
- 是否已修：已修，提交 `c063bcd0`

### 5. `SandboxBgTracker.on_complete` 是否幂等

- 严重程度：无问题
- 位置：
  - `host/src/blade_agent/host/execution/sandbox_bg.py:103-119,214-231`
  - 测试：`tests/test_sandbox_bg_tracker.py:271-288`
- 结论：
  - `stop()` 路径先取消轮询 task，再手动 `_mark_completed()`。
  - `_mark_completed()` 受 `task.completed` 保护，即使 stop 路径和自然结束路径竞争，也只会触发一次回调。
- 是否已修：不需要

### 6. `stop_background` 后轮询 task 的资源释放

- 严重程度：无问题
- 位置：
  - `host/src/blade_agent/host/execution/sandbox_bg.py:103-119`
- 结论：
  - `stop()` 会显式 `cancel()` 轮询 task，并 `await asyncio.gather(..., return_exceptions=True)` 等待其退出。
  - 这条主路径没有遗留轮询协程的问题。
  - 另有一个低价值点：`_RuntimeBackgroundManager.wait_for_completion()` 会取消 pending waiter 但不再二次 `await`，理论上有微弱的任务清理不够彻底风险，不过当前调用面很窄，未见行为性 bug。
- 是否已修：不需要

### 7. `LocalBackgroundProvider` / runtime 是否会出现多 session `bg_id` 冲突

- 严重程度：major
- 位置：
  - 修复前：`host/src/blade_agent/host/execution/local.py:461-463`（每个 runtime 从 `bg-1` 重新计数）
  - 修复后：
    - `host/src/blade_agent/host/execution/local.py:58-63,135-158`
    - 测试：`tests/test_host_execution.py:119-150`
- 问题：
  - 每个 `LocalExecutionRuntime` 都从 `bg-1` 开始编号。
  - `SessionExecutionRuntime.get_background_status()` / `BashToolProvider` 的回填读取只拿 task id，不带 session 维度。
  - 结果是两个 session 各自首个后台任务都叫 `bg-1` 时，后启动 session 可能读到先前 session 的状态/日志路径，形成跨 session 串线。
- 修复方案：
  - 给每个 runtime 增加稳定随机前缀，生成全局唯一的后台任务 id，例如 `bg-<runtime-prefix>-<n>`。
  - 保持现有 manager / API 形状不变，直接从源头消除碰撞。
- 是否已修：已修，提交 `4ae09f00`

### 8. `reap_orphans` 是否会清理 bg 日志卷的宿主目录

- 严重程度：无问题
- 位置：
  - `host/src/blade_agent/host/sandbox/docker.py:803-846`
- 结论：
  - 不会清理宿主机 `bg_logs` 目录，只会移除孤儿容器。
  - 这与 spec 的“日志留存在宿主侧便于事后查看”一致，不是回归。
  - 宿主目录生命周期仍由 session 根目录生命周期决定；这是 session 清理策略问题，不是本 PR 新引入的容器泄漏。
- 是否已修：不需要

### 9. `_read_background_status_file()` 的 `OSError -> last_known` 与 tracker overlay

- 严重程度：minor
- 位置：
  - `host/src/blade_agent/host/sandbox/docker_bg.py:223-239`
  - `host/src/blade_agent/host/execution/sandbox_bg.py:233-260`
- 问题：
  - provider 在 `OSError` 或最终 `JSONDecodeError` 时直接返回 `last_known`，但不会把“这是陈旧状态”告诉 tracker。
  - tracker 随后会把这份旧的 `running` 状态当成新鲜状态做 liveness overlay；如果进程此时已自然退出但最新 `done` 还没读到，可能被误判为 `failed/pgroup_lost`。
- 修复方案 / 是否已修：
  - 本轮未修。
  - 评估为低概率边界风险：需要同时满足“状态文件读失败”和“恰好落在终态切换窗口”。
  - 后续若要彻底消除，应让 provider 显式返回 `stale/fresh/missing` 读取来源，再由 tracker 区分处理。

### 10. supervisor trap 写 `failed` 后会不会被后续 `wait` 覆盖

- 严重程度：无问题
- 位置：
  - `host/src/blade_agent/host/sandbox/_bg_supervisor.sh:80-128`
  - 测试：`tests/test_bg_supervisor_script.py:151-205`
- 结论：
  - trap 只做 best-effort 中间态写入，并不 `exit`。
  - 主流程随后继续 `wait "$USER_PID"`，再以真实 `exit_code` 重写终态。
  - stop 集成测试已经验证最终 `status.json` 里会得到带真实退出码的终态，而不是 trap 写入的空退出码版本。
- 是否已修：不需要

### 11. `read_last_active` 从 `docker.py` 移到 `docker_bg.py`

- 严重程度：无问题
- 位置：
  - `host/src/blade_agent/host/sandbox/docker_bg.py:261-294`
  - 对比 `main` 版本：逻辑等价，仅位置迁移
- 结论：
  - 迁移本身是轻量重构，不改变调用点行为。
  - 心跳文件路径、label key、保护窗口逻辑均与原实现保持一致。
  - 未发现引入回归或额外 scope creep。
- 是否已修：不需要

## 验证

本轮只跑针对性测试，未跑完整测试套件：

```bash
uv run pytest tests/test_sandbox_docker_provider.py -k background_paths_reject_path_traversal
uv run pytest tests/test_sandbox_local_background.py -k path_like_bg_id
uv run pytest tests/test_host_execution.py -k distinct_background_ids_per_session
uv run pytest tests/test_host_execution.py -k drop_session_stops_background_tasks
uv run pytest tests/test_bg_supervisor_script.py tests/test_sandbox_bg_tracker.py tests/test_bash_sandbox_cwd.py tests/test_host_execution.py tests/test_sandbox_local_background.py tests/test_sandbox_docker_provider.py
```

结果：

- `38 passed, 2 skipped`
