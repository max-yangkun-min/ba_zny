# BgBash 后台任务简化设计

## 背景

当前 BgBash 后台任务机制过于复杂且存在 bug：

- 容器内有 supervisor 脚本负责写 status.json / combined.log / pgid / heartbeat
- host 侧有 `SandboxBgTracker`（580 行），轮询 status.json 并做多层 liveness 修正
- bg_id 顺序递增（BG01, BG02…），服务重启后归零，撞上磁盘残留的 status.json 导致冲突报错
- 系统提示词没有告诉智能体如何停止旧任务，智能体遇到冲突后死循环

对比 OpenAI Codex CLI：后台进程纯内存 HashMap + PTY fd，没有任何磁盘持久化，代码量极小。

## 设计目标

1. 删除 supervisor 脚本和 status.json 轮询，host 通过 exec stream 直接管理后台任务
2. bg_id 改为随机分配，消除重启后 ID 碰撞
3. 保留容器内最薄的 wrapper（setsid + 写 pid/pgid），支持 stop 和 host 重启后的降级恢复
4. 保持现有 API / 事件 / callback 接口不变

## 架构对比

```
现在（4 层）：
  BgBash → run_background → sandbox.start_background(detach=True)
    → supervisor.sh 写 status.json / combined.log / pgid / heartbeat
    → SandboxBgTracker 轮询 status.json → overlay liveness → _mark_completed

改后（2 层）：
  BgBash → run_background → sandbox.start_background(stream=True)
    → 薄 wrapper（setsid + 写 pid/pgid）
    → host asyncio task 读 exec stream → 内存状态 → _mark_completed
```

## 详细设计

### 1. 容器内薄 wrapper

替换现有 `_bg_supervisor.sh`（心跳循环 + status.json + 信号处理），新 wrapper 只做三件事：

```bash
#!/bin/sh
# _bg_wrapper.sh <bg_id> <cwd>
BG_DIR="$HOME/.agent/bg_tasks/$1"
mkdir -p "$BG_DIR"

cd "$2" || exit 1

# 启动用户命令，setsid 创建独立进程组
setsid sh -c 'echo $$ > '"$BG_DIR/pid"' && exec "$@"' _ "$@" &
CHILD=$!
echo "$CHILD" > "$BG_DIR/pgid"

wait "$CHILD"
echo $? > "$BG_DIR/exitcode"
```

职责边界：
- **wrapper 负责**：setsid 隔离进程组、写 pid/pgid/exitcode
- **wrapper 不负责**：状态轮询、心跳、日志文件、status.json

### 2. host 侧 exec stream 管理

`start_background` 改为 `exec_start(detach=False, stream=True)`，host 持有 stream 连接：

```python
async def start_background(self, bg_id, command, *, cwd, env=None):
    container = await self._ensure_container("default")
    
    resp = await asyncio.to_thread(
        api.exec_create,
        container.id,
        cmd=[WRAPPER_PATH, bg_id, cwd, "sh", "-c", command],
        environment=env or {},
    )
    exec_id = unwrap_exec_id(resp)
    
    # 不 detach，保持 stream 连接
    stream = await asyncio.to_thread(
        api.exec_start, exec_id, detach=False, stream=True, demux=True,
    )
    
    return exec_id, stream
```

host 侧启动后台 asyncio task 读 stream，复用现有 `BackgroundManager` 的模式：

```python
async def _read_stream(self, task: BgTask, stream, exec_id):
    try:
        for stdout_chunk, stderr_chunk in stream:
            if stdout_chunk:
                self._record_output(task, stdout_chunk)
            if stderr_chunk:
                self._record_output(task, stderr_chunk)
    finally:
        # stream 关闭 = 进程结束
        inspect = await asyncio.to_thread(api.exec_inspect, exec_id)
        task.exit_code = inspect.get("ExitCode")
        task.status = "done" if task.exit_code == 0 else "failed"
        self._mark_completed(task)
```

### 3. bg_id 随机分配

```python
def _next_bg_id(self) -> str:
    return f"bg-{uuid.uuid4().hex[:8]}"
```

- 不再顺序递增，不再检查磁盘残留
- 格式校验沿用 `_VALID_BG_ID` 正则（`^[A-Za-z0-9][A-Za-z0-9._-]*$`）
- 内存 set 去重，防止极低概率的碰撞

### 4. stop 机制

```python
async def stop_background(self, bg_id):
    # 优先通过容器内 pgid 杀进程组
    pgid = self._read_pgid(bg_id)
    if pgid:
        container.exec_run(cmd=["kill", "-TERM", "--", f"-{pgid}"])
    
    # 等待 stream reader task 自然结束（进程退出后 stream 关闭）
    await asyncio.wait_for(task.reader_task, timeout=5.0)
```

不再依赖 supervisor 的 stop 子命令。pgid 文件由薄 wrapper 写入，host 读取后直接 exec kill。

### 5. host 重启后降级恢复

host 重启后内存状态丢失，但 `.agent/bg_tasks/{bg_id}/` 目录仍在：

- `pgid` 文件 → 可用 `kill -0 -PGID` 探测进程是否还活
- `exitcode` 文件 → wrapper 正常结束时写入

恢复逻辑（可选，非 MVP）：

```python
def _recover_orphans(self):
    for bg_dir in bg_tasks_root.iterdir():
        pgid = (bg_dir / "pgid").read_text().strip()
        exitcode_path = bg_dir / "exitcode"
        if exitcode_path.exists():
            # 已结束，标记 done/failed
        elif self._pgid_alive(pgid):
            # 仍在跑，但无法恢复 stream，标记 lost
        else:
            # 进程已死但没写 exitcode，标记 lost
```

MVP 阶段不做恢复，行为与 Codex 一致：重启后旧任务状态丢失，新任务从干净状态开始。

### 6. 提示词补充

在 `DEFAULT_BASE_PROMPT_COMMON` 中增加后台任务管理指引：

```
- BgBash 启动失败提示"已有活跃后台任务"时，先用 `blade bg list` 查看，
  再用 `blade bg stop <task_id>` 停止旧任务后重试
```

在 BgBash 冲突错误消息中附加具体命令：

```
bg_id 'xxx' 已有活跃后台任务。请执行 `blade bg stop xxx` 停止旧任务后重试。
```

### 7. 日志持久化

exec stream 的输出同时写入：
- **内存**：`list[str]`，最近 500 行（与现有 `BackgroundManager` 一致）
- **磁盘**：`.agent/bg_tasks/{bg_id}/combined.log`（行缓冲写入）

磁盘日志保留是因为 `blade bg logs` CLI 和 REST API 需要在 host 重启后仍能读取历史日志。

## 删除清单

| 文件 | 动作 |
|------|------|
| `host/sandbox/_bg_supervisor.sh` | 删除 |
| `host/sandbox/docker_bg.py` 中 supervisor 相关逻辑 | 大幅简化 |
| `host/execution/sandbox_bg.py` SandboxBgTracker | 大幅简化（删除 overlay / liveness / run_nonce / placeholder 等） |
| `host/sandbox/docker_bg.py:175-183` 防重入检查 | 删除（随机 ID 不碰撞） |
| `host/execution/local.py:449-473` 顺序 ID 分配 | 替换为随机 ID |

## 保留清单

| 组件 | 保留原因 |
|------|----------|
| `.agent/bg_tasks/{bg_id}/` 目录结构 | REST API / CLI 的查询入口 |
| `pid` / `pgid` 文件 | stop 和 host 重启后探测 |
| `combined.log` 磁盘文件 | 历史日志查询 |
| `blade bg list/status/logs/stop` CLI | 智能体管理接口不变 |
| `bg:started` / `bg:tasks_completed` 事件 | 前端和唤醒链路不变 |
| `on_complete` callback 接口 | 完成通知链路不变 |

## 风险与缓解

| 风险 | 缓解 |
|------|------|
| Docker exec stream 长时间运行（数小时）可能因 read timeout 断开 | 配置 Docker client timeout 为 None；stream 断开时用 `exec_inspect` 确认最终状态 |
| host 断联后容器内进程成为孤儿 | 薄 wrapper 用 setsid，stop 通过 pgid 杀进程组；session 销毁时 stop_all |
| host 重启后丢失内存状态 | MVP 不恢复（与 Codex 一致）；后续可选做 orphan 扫描 |
| 现有测试依赖 status.json | 需更新 `test_bgbash_sandbox.py`、`test_sandbox_bg_tracker.py` 等 |

## 实施计划

- [ ] 1. 新建薄 wrapper 脚本 `_bg_wrapper.sh`，替换 `_bg_supervisor.sh`
- [ ] 2. 改造 `docker_bg.py`：exec stream 模式，删除 supervisor 启停逻辑
- [ ] 3. 简化 `sandbox_bg.py`：删除 overlay / liveness / run_nonce，改为 stream reader
- [ ] 4. `local.py`：bg_id 改随机分配，删除 `_background_id_available` 磁盘检查
- [ ] 5. 提示词和错误消息补充 `blade bg stop` 指引
- [ ] 6. 更新测试
- [ ] 7.（可选）host 重启后 orphan 扫描恢复
