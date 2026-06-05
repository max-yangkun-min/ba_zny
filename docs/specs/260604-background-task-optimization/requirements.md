# 需求文档

## 简介

后台任务优化用于解决三个问题：

- 用户需要知道当前会话中有多少后台程序正在运行，以及这些程序是否已经结束。
- 智能体需要稳定、低成本地查看后台任务状态和日志，而不是直接读取 `.agent/bg_tasks` 内部文件。
- 后台 Bash 需要更好管理，包括日志持续可读、进程可定位、任务可停止、完成后可唤醒智能体。

本功能不引入新的工具 schema。智能体仍通过 Bash 调用 `blade bg ...`，由 CLI 作为后台任务管理的稳定入口。底层运行协议继续保留 `.agent/bg_tasks/{task_id}`，但默认不暴露给用户和智能体。

## 需求

### 需求 1 - 用户可知道后台程序数量

**用户故事：** 作为用户，我想知道当前会话里有哪些后台程序正在运行或已经结束，以便判断系统是否仍在执行构建、测试、服务启动等任务。

#### 验收标准

1. 当会话存在后台任务时，系统应该能返回后台任务列表。
2. 当后台任务列表返回给前端或 CLI 时，每个任务应该包含公开句柄、描述、状态、运行时长、退出码等业务可理解字段。
3. 当后台任务不存在时，CLI 应该返回空列表或“无后台任务”，而不是报错。
4. 当任务来自内部 runtime id 时，默认响应不应该暴露 `.agent/bg_tasks` 路径、内部 task id 或日志文件路径。
5. 当开发者显式使用 debug 模式时，系统可以返回内部 task id 和日志路径用于排查。

### 需求 2 - 智能体可实时查看后台日志

**用户故事：** 作为智能体，我想用稳定命令读取后台任务的最近日志，以便判断服务是否启动成功、测试是否失败、构建是否卡住。

#### 验收标准

1. 当智能体执行 `blade bg logs <handle> --json` 时，CLI 应该通过 REST 获取后台任务日志。
2. 当智能体未指定句柄且当前只有一个后台任务时，CLI 应该自动选择该任务。
3. 当智能体未指定句柄且当前有多个后台任务时，CLI 应该返回明确错误，提示可用句柄。
4. 当读取日志时，CLI 应该支持 `--tail N` 控制返回行数，避免把大量日志放入上下文。
5. CLI 不应该总结日志、不应该判断失败原因；这些智能处理由 LLM 根据结构化状态和日志内容完成。

### 需求 3 - 后台 Bash 可被稳定管理

**用户故事：** 作为智能体，我想在后台启动 Bash 后继续管理该任务，以便停止不需要的服务或继续跟踪任务完成情况。

#### 验收标准

1. 当智能体调用 `BgBash` 启动后台任务时，返回内容应该直接包含公开 `handle`，而不是直接暴露内部 task id。
2. 当任务运行在 sandbox 中时，底层协议应该持续写出 `combined.log`、`status.json`、`heartbeat`、`exitcode` 等运行事实。
3. 当 sandbox wrapper 能获取进程信息时，底层协议应该写出 `pid` 和 `pgid`，便于智能体通过 Bash 做端口和进程排查。
4. 当智能体执行 `blade bg status <handle> --json` 时，响应应该包含 `pid`、`pgid`、`exit_code` 和最近输出。
5. 当智能体执行 `blade bg stop <handle>` 时，CLI 应该调用后端 stop 接口停止任务。

### 需求 4 - 后台任务协议兼容现有链路

**用户故事：** 作为开发者，我想保留现有 `BashToolProvider -> CommandRunner.run_background -> SessionExecutionRuntime -> LocalExecutionRuntime -> Sandbox.start_background` 链路，以便减少改动面。

#### 验收标准

1. `CommandRunner.run_background()` 方法签名不应该因为本次优化改变。
2. `BgBash`、REST API、完成唤醒逻辑应该继续可用。
3. 新增功能应该向下增强 sandbox background 协议，而不是引入全新的 Executor 框架。
4. 现有后台任务完成后，仍应该通过原有完成通知链路唤醒智能体。

### 需求 5 - sandbox 内可使用 blade CLI

**用户故事：** 作为智能体，我想在 sandbox Bash 中直接运行 `blade bg ...`，无需知道后端地址、token 或 CLI 安装位置。

#### 验收标准

1. 当 sandbox 容器创建时，系统应该让 `blade` 命令在容器内可执行。
2. 当会话运行时，系统应该注入 `BLADE_API_URL`、`BLADE_API_TOKEN` 和 `BLADE_SESSION_ID`。
3. 当镜像本身没有预装 `blade` 时，系统应该通过挂载本地 `cli/dist/blade` 提供命令。
4. 当本地 CLI 二进制不存在时，系统应该记录明确 warning，提示先构建 CLI。
