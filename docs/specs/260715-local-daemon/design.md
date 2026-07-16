# Local Daemon 设计文档

## 概述

允许用户在本地运行一个 daemon 进程，替代 Docker 沙盒作为智能体的执行环境。daemon 通过纯 WebSocket 连接到 Blade Agent 后端，自动注册为运行时实例。新会话可选择绑定到某个 daemon，后续文件读写、Bash 命令执行等操作在 daemon 端本地执行。

### 核心价值

- **开发者本地调试**：直接在本机环境开发和调试，无需 Docker 容器中转
- **性能提升**：省去容器启动、文件同步的开销
- **环境丰富**：直接使用本机已安装的工具链

## 架构

```
┌─────────────────────────────────────────────────────┐
│  Blade Agent Server                                 │
│                                                     │
│  SessionExecutionRuntime                            │
│    ├─ session_1 → LocalExecRuntime(Docker)          │
│    ├─ session_2 → LocalExecRuntime(DaemonProvider)  │
│    └─ session_3 → LocalExecRuntime(Docker)          │
│                                                     │
│  DaemonRegistry                                     │
│    ├─ dmi_abc → DaemonConnection(ws)  ← MacBook     │
│    └─ dmi_def → DaemonConnection(ws)  ← 工作站      │
│                                                     │
│  REST: /api/daemon/*                                │
│  WebSocket: /ws/daemon                              │
└──────────────┬──────────────────────────────────────┘
               │ 纯 WebSocket（daemon 主动连接）
               │
┌──────────────▼──────────────────────────────────────┐
│  blade daemon connect（Go CLI）                      │
│                                                     │
│  --backend https://ba.example.com                   │
│  --key dk_xxxx                                      │
│  --workspace ~/my-project                           │
│                                                     │
│  机器指纹: sha256(hostname|username|MACs)[:12]       │
│  工作目录: ~/.blade/智能助手工作空间/<session_id>/     │
│                                                     │
└─────────────────────────────────────────────────────┘
```

## 连接与鉴权

- **密钥**：每用户一个（`dk_<16hex>`），存 `user_preferences` 表。重置作废旧的，已连接 daemon 被强制下线
- **连接**：`GET /ws/daemon?key=<key>&machine_id=<id>&hostname=<h>&blade_home=<path>&os=<os>&arch=<arch>`
- **机器指纹**：`sha256(hostname | os_username | sorted_MAC_addrs)[:12]`，同一台机器同一 OS 用户始终相同
- **实例注册**：daemon 连接时按 `(user_id, machine_id)` 自动 upsert 到 `daemon_instances` 表，不需手工注册

## 数据模型

### daemon_instances 表（server 层）

| 列 | 类型 | 说明 |
|---|---|---|
| id | TEXT PK | `dmi_<uuid[:12]>` |
| user_id | TEXT | 所属平台用户 |
| machine_id | TEXT | 机器指纹 |
| label | TEXT | 显示名称，默认 hostname |
| hostname | TEXT | daemon 上报 |
| os | TEXT | `darwin`/`linux`/`windows` |
| arch | TEXT | `arm64`/`amd64` |
| blade_home | TEXT | daemon 的 `~/.blade` 路径 |
| workspace | TEXT | `--workspace` 参数 |
| allowed_paths | TEXT | JSON 数组，白名单 |

`UNIQUE(user_id, machine_id)` — 同一用户同一机器指纹只有一条记录。

### session_runtime 表（host 层）

| 列 | 类型 | 说明 |
|---|---|---|
| session_id | TEXT PK | 1:1 绑定 |
| runtime_type | TEXT | `sandbox` / `daemon` |
| daemon_id | TEXT | FK → daemon_instances.id |
| blade_home | TEXT | init_session RPC 返回的真实工作目录路径 |
| bound_at | TEXT | 绑定时间 |

session 创建时写入，**创建后不可变**。

## 路径体系

daemon 模式下存在**两条独立路径**：

| | 本地存储路径（server 端） | 展示/执行路径（daemon 端） |
|---|---|---|
| 用途 | history、metadata、session index | agent 的 cwd、文件操作、命令执行 |
| 来源 | `sandbox_workspace_for_session()` | daemon `init_session` RPC 返回 |
| 示例 | `workspace/users/<uid>/智能助手工作空间/<sid>` | `C:\Users\test\.blade\智能助手工作空间\<sid>` |

**路径绝不在 server 端拼接**。daemon 通过 `init_session` RPC 创建目录并返回 `filepath.Abs()` 后的真实路径，server 原样存储和使用。

`DaemonSandboxProvider` 设置 `passthrough_paths=True`，`Sandbox` 层对所有路径原样透传，不做 `Path()` 解析或相对路径转换。daemon 端的 `resolvePath` 负责安全检查。

## RPC 协议

server → daemon 的 JSON 消息：

| method | params | 说明 |
|---|---|---|
| `init_session` | `{session_id}` | 创建 session 工作目录，返回 `{workspace_path}` |
| `execute_command` | `{command, cwd, timeout_sec, env}` | 执行命令 |
| `read_file` | `{path}` | 读文件（base64） |
| `write_file` | `{path, content_base64}` | 写文件 |
| `list_dir` | `{path}` | 列目录 |
| `ping` | `{}` | 心跳 |

daemon → server 的响应：`{type: "response", id, ok, result, error}`

## Session 生命周期

1. **创建**：`POST /api/sessions {runtime_type: "daemon", daemon_id: "dmi_xxx"}`
   - 校验 daemon 在线 → 调 `init_session` RPC → 存 `session_runtime` 绑定
   - daemon 离线则拒绝创建（409）
2. **执行**：`_create_sandbox_provider` 按 `session_runtime` 记录选 `DaemonSandboxProvider`
3. **断线**：daemon 离线时工具调用抛 `DaemonOfflineError`，不回退到 sandbox
4. **重连**：daemon 重连后同一 `machine_id` 复用实例记录，session 自动恢复

## 前端 UI

设置页新增「运行时」标签：

- **运行时选择**：Blade 沙盒（默认）/ daemon 实例列表（自动出现，显示 hostname + os/arch + 在线状态）
- **daemon 管理**：改名、删除（仅离线时）、显示 machine_id
- **密钥管理**：一个 key，明文显示，重置/作废
- **启动说明**：按当前系统（macOS/Linux/Windows）显示下载 + 前置命令 + 启动命令，其他版本可展开筛选

## Go CLI

`blade daemon connect --backend <url> --key <key> [--workspace <path>]`

- 与 `blade daemon --sock <path>` 向后兼容（沙盒内 listen 模式不受影响）
- 上报 hostname、OS 用户名、os/arch、blade_home、machine_id
- RPC 请求日志：`[rpc] execute_command cmd="..." cwd=... OK (3.2s)`
- 多平台编译：`cd cli && make build-daemon`（darwin/linux/windows × arm64/amd64）
