# 技术设计

## 架构概览

本次优化分为三层：

```text
底层 runtime 协议
  .agent/bg_tasks/{task_id}/status.json
  .agent/bg_tasks/{task_id}/combined.log
  .agent/bg_tasks/{task_id}/pid
  .agent/bg_tasks/{task_id}/pgid
        ↑
中层服务封装
  SandboxBgTracker / BackgroundManager / Engine / REST
        ↑
上层稳定入口
  blade bg list/status/logs/stop
```

核心原则：

- 保留现有 `BgBash` 和 `CommandRunner.run_background()` 接口。
- 保留 `.agent/bg_tasks` 作为运行时事实来源。
- 新增 `blade bg` 作为智能体和用户访问后台任务的稳定入口。
- CLI 只返回结构化事实，不做日志总结或失败原因分析。
- 默认隐藏内部 task id、PID 文件路径、日志路径；开发排查使用 `--debug`。

## 数据模型

### 内部任务 ID

内部任务 ID 由 runtime 使用，例如：

```text
bg-4695ba05-1
```

内部 ID 用于 `.agent/bg_tasks/{task_id}` 目录和 tracker 读写，不默认展示给智能体。

### 公开句柄

公开句柄由系统生成，例如：

```text
t1
t2
t3
```

句柄映射保存在：

```text
.agent/bg_tasks/index.json
```

映射由 `BackgroundTaskHandleStore` 维护，按会话隔离。`Engine` 在列出、读取、停止任务时会确保内部 ID 有对应公开句柄。
当 `BgBash` 启动任务并拿到内部 ID 后，Engine 会立即调用同一个 store 分配公开句柄，因此工具结果可以直接返回 `handle`，不需要先执行 `blade bg list`。

### 公开响应

普通模式返回：

```json
{
  "handle": "t1",
  "id": "t1",
  "description": "运行前端服务",
  "status": "running",
  "pid": 1234,
  "pgid": 1234,
  "elapsed_seconds": 12.3,
  "exit_code": null,
  "recent_output": ["VITE ready"],
  "output_lines_count": 20
}
```

debug 模式额外返回：

```json
{
  "internal_id": "bg-4695ba05-1",
  "task_id": "bg-4695ba05-1",
  "command": "pnpm dev",
  "log_path": ".agent/bg_tasks/bg-4695ba05-1/combined.log",
  "heartbeat_at": "..."
}
```

## 状态机

### sandbox 任务状态

sandbox 后台任务由 wrapper 和 tracker 维护扩展状态：

```text
starting -> running -> succeeded
starting -> running -> failed
running  -> cancelled
running  -> lost
running  -> timeout
```

辅助事实：

- `pid`：用户命令主进程 PID。
- `pgid`：用户命令进程组 ID。
- `exitcode`：终态退出码。
- `heartbeat`：运行期间持续更新时间。
- `combined.log`：stdout/stderr 合并日志。

### host/local 兼容状态

旧 `BackgroundManager` 仍使用：

```text
running -> done
running -> failed
```

API/CLI 不强制改写状态，优先透传底层事实。LLM 根据 `status`、`exit_code` 和日志判断后续动作。

## CLI 设计

新增命令：

```bash
blade bg list --json
blade bg status [handle] --json
blade bg logs [handle] --tail 80 --json
blade bg stop [handle] --json
```

行为：

- `list`：列出当前会话后台任务。
- `status`：查看指定任务状态；只有一个任务时可省略 handle。
- `logs`：读取指定任务最近日志；只有一个任务时可省略 handle。
- `stop`：停止指定任务；只有一个任务时可省略 handle。

CLI 通过 `BLADE_SESSION_ID` 定位当前会话，通过 `BLADE_API_URL` 和 `BLADE_API_TOKEN` 调用 REST。

## REST API

保留现有 API：

```text
GET  /api/sessions/{session_id}/background-tasks
GET  /api/sessions/{session_id}/background-tasks/{task_id}
POST /api/sessions/{session_id}/background-tasks/{task_id}/stop
```

增强点：

- `task_id` 参数可以是公开句柄，也可以是内部 ID。
- 列表和详情默认返回公开字段。
- `debug=true` 时返回内部字段。
- 详情接口支持 `tail` 控制日志行数。

## BgBash 输出

`BgBash` 保留内部 metadata 中的 `task_id`，用于事件和完成唤醒。

工具输出改为：

```json
{
  "status": "running",
  "description": "运行服务",
  "cwd": "/workspace",
  "handle": "t1"
}
```

这样智能体可以直接使用公开句柄继续查询状态和日志，同时不会默认在回答中暴露内部 task id 或 `.agent/bg_tasks` 路径。

## sandbox CLI 注入

Docker sandbox 创建容器时新增只读挂载：

```text
host:      cli/dist/blade
container: /usr/local/bin/blade
```

路径选择：

1. 如果设置 `BLADE_CLI_PATH`，优先使用该路径。
2. 否则使用仓库内默认路径 `cli/dist/blade`。
3. 如果二进制不存在，记录 warning，不阻塞容器创建。

这样即使 sandbox 镜像没有预装 `blade`，当前开发版本的 CLI 也能在容器内使用。

## 测试策略

- Python：
  - `tests/test_background.py` 覆盖公开句柄、debug 字段、后台任务完成等待。
  - `tests/test_sandbox_local_background.py` 覆盖本地 sandbox 后台协议。
  - `tests/test_tool_providers.py` 覆盖 `BgBash` 输出不暴露内部 ID。
- Go：
  - `cli/internal/cmd/bg_test.go` 覆盖 `blade bg stop` 调用 `/stop` endpoint。
  - `go test ./...` 覆盖 CLI 命令构建和 HTTP 行为。
- 构建：
  - `cd cli && make build` 生成 `cli/dist/blade`。
  - sandbox 容器内验证 `command -v blade && blade version`。

## 边界和风险

- 旧 sandbox 容器在补丁前创建时不会自动获得 `/usr/local/bin/blade` 挂载，需要重建容器。
- CLI 不做日志总结，LLM 必须读取 `status/logs` 后自行判断。
- host/local 任务仍可能返回旧状态 `done`，调用方需要兼容 `succeeded` 和 `done`。
- 如果本地未构建 CLI，sandbox 内不会有 `blade`，但日志会提示 `cd cli && make build`。
