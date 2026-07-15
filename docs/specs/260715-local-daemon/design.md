# Local Daemon 设计文档

## 概述

允许用户在本地运行一个 daemon 进程，替代 Docker 沙盒作为智能体的执行环境。daemon 主动连接到 Blade Agent 后端，注册为该用户的"本地运行时"。一旦启用，该用户的新会话将把文件读写、Bash 命令执行等操作下发到 daemon，而非 Docker 容器。

### 核心价值

- **开发者本地调试**：直接在本机环境开发和调试技能/应用，无需 Docker 容器中转
- **性能提升**：省去容器启动、文件同步的开销
- **环境丰富**：直接使用本机已安装的工具链（IDE、编译器、数据库客户端等）

## 架构

```
┌─────────────────────────────────────────────────────┐
│  Blade Agent Server                                 │
│                                                     │
│  SessionExecutionRuntime                            │
│    ├─ session_1 → LocalExecRuntime(Docker)          │
│    ├─ session_2 → LocalExecRuntime(DaemonProvider)  │  ← daemon 用户的会话
│    └─ session_3 → LocalExecRuntime(Docker)          │
│                                                     │
│  DaemonRegistry                                     │
│    └─ user_abc → DaemonConnection(ws)               │
│                                                     │
│  REST: /api/daemon/*                                │
│  WebSocket: /daemon/connect                         │
└──────────────┬──────────────────────────────────────┘
               │ WebSocket (daemon 主动连接)
               │
┌──────────────▼──────────────────────────────────────┐
│  Local Daemon (用户本机)                             │
│                                                     │
│  blade-daemon --backend https://ba.example.com      │
│               --key dk_xxxx                         │
│               --workspace ~/my-project              │
│                                                     │
│  ┌─ CommandExecutor (subprocess)                    │
│  ├─ FileManager (本地文件读写)                       │
│  ├─ BackgroundManager (后台任务)                     │
│  └─ WorkspaceRoot: ~/my-project/.blade/             │
│                                                     │
└─────────────────────────────────────────────────────┘
```

### 连接方向：daemon → server（反向连接）

daemon 主动通过 WebSocket 连接到 server，而非 server 连接到 daemon。原因：

1. 用户本机通常在 NAT/防火墙后，server 无法主动触达
2. daemon 端只需知道 server 地址 + key，无需暴露端口
3. key 作为身份凭证，server 验证后关联到用户

## 核心组件设计

### 1. Daemon Key（连接密钥）

用户在设置页面生成一个 daemon key（类似 API Key），用于 daemon 鉴权。

```
格式：dk_<32位随机hex>
示例：dk_a1b2c3d4e5f6...
```

- 每个用户同时只能有一个活跃的 daemon key
- 生成新 key 自动作废旧 key
- key 存储在 `users` 表的 `daemon_key_hash` 字段（bcrypt 哈希存储）

### 2. Daemon 连接协议

daemon 启动后通过 WebSocket 连接到 server：

```
ws(s)://ba.example.com/daemon/connect?key=dk_xxxx
```

连接建立后，server 和 daemon 之间通过 JSON 消息通信（复用现有 `SandboxDaemonClient` 的协议格式）：

#### 消息格式

```typescript
// server → daemon：请求执行
interface DaemonRequest {
  id: string               // 请求 ID，用于关联响应
  method: "execute" | "execute_stream" | "read_file" | "write_file"
        | "list_dir" | "grep" | "bg_start" | "bg_stop" | "bg_status" | "ping"
  params: Record<string, any>
}

// daemon → server：执行结果
interface DaemonResponse {
  id: string               // 对应请求 ID
  ok: boolean
  result?: any
  error?: string
}

// daemon → server：流式输出（execute_stream）
interface DaemonStreamChunk {
  id: string               // 对应请求 ID
  stream: true
  chunk: {
    type: "stdout" | "stderr" | "end"
    data?: string
    exit_code?: number
  }
}
```

#### 心跳

- server 每 30s 发送 `ping`，daemon 回复 `pong`
- 连续 3 次无响应视为断线，server 标记 daemon 离线
- daemon 断线后自动重连（指数退避，最长 60s）

### 3. DaemonSandboxProvider

新增 `SandboxProvider` 实现，通过 WebSocket 将操作转发到 daemon：

```
host/src/blade_agent/host/sandbox/daemon_provider.py
```

```python
class DaemonSandboxProvider:
    """通过 WebSocket 连接将命令转发到用户本地 daemon 的 SandboxProvider。"""

    # 实现 SandboxProvider + StreamingProvider + BackgroundProvider
    # 不实现 DepsInstallProvider（daemon 环境由用户自行管理）

    def __init__(self, ws_connection, workspace_root: str, session_id: str):
        self._ws = ws_connection
        self._workspace_root = workspace_root
        self._session_id = session_id

    async def execute_command(self, command, cwd, timeout, env, sandbox_type):
        resp = await self._rpc("execute", {
            "command": command,
            "cwd": cwd or self._session_dir,
            "timeout": timeout,
            "env": env,
        })
        return ExecuteResult(exit_code=resp["exit_code"], output=resp["output"])

    async def read_file(self, path):
        resp = await self._rpc("read_file", {"path": path})
        return resp["content"]

    # ... 其他方法类似
```

### 4. DaemonRegistry

server 端维护 daemon 连接注册表：

```
host/src/blade_agent/host/daemon/registry.py
```

```python
class DaemonRegistry:
    """管理所有活跃的 daemon WebSocket 连接。"""

    # user_id → DaemonConnection
    _connections: dict[str, DaemonConnection]

    def register(self, user_id: str, ws) -> None: ...
    def unregister(self, user_id: str) -> None: ...
    def get(self, user_id: str) -> DaemonConnection | None: ...
    def is_online(self, user_id: str) -> bool: ...
```

### 5. 沙盒工厂的分支逻辑

修改 `_engine_runtime.py` 中的 `_create_sandbox_provider()`：

```python
def _create_sandbox_provider(self, root, session_id):
    user_id = self._get_session_user(session_id)

    # 检查用户是否启用了 daemon 且 daemon 在线
    if self._daemon_registry.is_online(user_id):
        user_pref = self._get_user_preference(user_id, "runtime.use_daemon")
        if user_pref:
            conn = self._daemon_registry.get(user_id)
            return DaemonSandboxProvider(conn.ws, conn.workspace_root, session_id)

    # 回退到 Docker
    return DockerSandboxProvider(...)
```

### 6. 工作空间目录结构

daemon 将用户指定的目录作为工作空间根：

```
~/my-project/                  ← daemon --workspace 指定的目录
├── .blade/                    ← 智能体开发空间（daemon 自动创建）
│   ├── sessions/              ← 会话工作目录
│   │   ├── <session_id_1>/
│   │   └── <session_id_2>/
│   └── skills/                ← 技能快照
├── src/                       ← 用户项目文件（智能体可读写）
├── package.json
└── ...
```

- daemon 启动时以 `--workspace` 指定的目录为根（默认为 CWD）
- `.blade/` 目录由 daemon 自动管理
- 智能体的文件操作限制在 workspace 范围内（path boundary 由 daemon 端强制检查）
- 会话工作目录映射：server 发送的路径是 `/root/智能助手工作空间/<session_id>/...`，daemon 将其翻译为 `<workspace>/.blade/sessions/<session_id>/...`

### 7. 前端 UI

在设置对话框的"通用"标签页中新增"本地运行时"区域：

```
┌─────────────────────────────────────────────────┐
│  设置                                            │
│                                                  │
│  通用 │ API Keys │ 环境变量 │ 高级               │
│  ─────────────────────────────────────────────── │
│                                                  │
│  后端地址                                         │
│  ┌─────────────────────────────────────────────┐ │
│  │ https://ba.example.com                      │ │
│  └─────────────────────────────────────────────┘ │
│                                                  │
│  本地运行时                                       │
│  ─────────────────────────────────────────────── │
│                                                  │
│  ● 已连接 ─ workspace: ~/my-project             │
│                                                  │
│  ☑ 新会话使用本地运行时                            │
│                                                  │
│  连接密钥                                         │
│  ┌──────────────────────────────────┐ [复制] [重新生成] │
│  │ dk_a1b2c3d4•••••                │            │
│  └──────────────────────────────────┘            │
│                                                  │
│  允许访问的路径                                    │
│  ┌─────────────────────────────────────────────┐ │
│  │ ~/                                    [✕]   │ │
│  │ ┌──────────────────────────┐  [添加]        │ │
│  └─────────────────────────────────────────────┘ │
│                                                  │
│  ⓘ 在本机执行: blade-daemon --backend <url>      │
│     --key <key> --workspace ~/my-project         │
│                                                  │
└─────────────────────────────────────────────────┘
```

状态显示：
- **未配置**：显示"生成密钥"按钮
- **已生成密钥 + daemon 离线**：灰色 `○ 未连接`，显示启动命令提示
- **daemon 在线**：绿色 `● 已连接`，显示 workspace 路径
- **会话进行中 + daemon 断线**：红色 `● 连接中断`，操作自动暂停等待重连

### 8. Daemon 进程实现

daemon 作为独立的 Python 包，可通过 pip 安装或直接下载二进制：

```
daemon/                        ← 新的顶层目录
├── pyproject.toml
├── src/blade_daemon/
│   ├── __main__.py           ← python -m blade_daemon 入口
│   ├── cli.py                ← CLI 参数解析 (click/typer)
│   ├── connection.py         ← WebSocket 连接管理 + 重连
│   ├── executor.py           ← 命令执行（subprocess）
│   ├── file_manager.py       ← 文件读写 + 路径安全检查
│   ├── background.py         ← 后台任务管理
│   ├── workspace.py          ← 工作空间目录管理
│   └── protocol.py           ← 消息序列化/反序列化
└── tests/
```

#### CLI 接口

```bash
# 基本启动
blade-daemon --backend https://ba.example.com --key dk_xxxx

# 指定工作空间
blade-daemon --backend https://ba.example.com --key dk_xxxx --workspace ~/my-project

# 限制并发命令数
blade-daemon --backend https://ba.example.com --key dk_xxxx --max-concurrent 5

# 前台运行（默认，方便查看日志）
blade-daemon --backend https://ba.example.com --key dk_xxxx

# 后台运行
blade-daemon --backend https://ba.example.com --key dk_xxxx --daemonize
```

## 安全设计

### 白名单工作路径

daemon 不是只能操作 `--workspace` 指定的单一目录。用户可在平台设置中配置**允许访问的路径白名单**，daemon 根据白名单决定哪些路径可读写和执行命令。

**设计要点：**

- 白名单存储在 server 端（用户偏好），daemon 连接时从 server 拉取，运行期间 server 可下发更新
- 默认白名单：`~/`（用户 home 目录），即开箱可访问 home 下所有目录
- 用户可在平台设置中添加额外路径（如 `/opt/data`、`/mnt/shared`），也可缩小范围（如只开放 `~/projects`）
- daemon 端强制校验：所有文件操作和命令执行的 `cwd` 必须落在白名单路径内，否则拒绝

```python
class PathGuard:
    """基于白名单的路径访问控制。"""

    def __init__(self, allowed_paths: list[str]):
        # 解析并规范化所有白名单路径
        self._allowed = [Path(p).expanduser().resolve() for p in allowed_paths]

    def validate(self, path: str) -> Path:
        resolved = Path(path).expanduser().resolve()
        if not any(resolved.is_relative_to(base) for base in self._allowed):
            raise SecurityError(
                f"Path {path} is outside allowed paths: {self._allowed}"
            )
        return resolved

    def update(self, allowed_paths: list[str]) -> None:
        """server 下发白名单更新时调用。"""
        self._allowed = [Path(p).expanduser().resolve() for p in allowed_paths]
```

**前端 UI（设置页中的白名单编辑）：**

```
允许访问的路径
┌─────────────────────────────────────────────┐
│  ~/                                    [✕]  │
│  /opt/data                             [✕]  │
│                                             │
│  ┌───────────────────────────────┐ [添加]    │
│  │ 输入路径...                    │          │
│  └───────────────────────────────┘          │
└─────────────────────────────────────────────┘
```

**协议扩展：** daemon 连接成功后 server 下发当前白名单；用户在平台修改白名单后 server 通过 WebSocket 推送 `config_update` 消息：

```typescript
// server → daemon：白名单更新
interface ConfigUpdate {
  type: "config_update"
  allowed_paths: string[]    // e.g. ["~/", "/opt/data"]
}
```

### 命令执行安全

- 所有命令的 `cwd` 必须在白名单路径内
- daemon 可配置命令黑名单（如 `rm -rf /`）
- 可选：限制命令执行为特定用户（非 root）

### 密钥安全

- daemon key 仅在生成时展示一次完整内容
- server 端只存储哈希值
- 重新生成 key 立即断开已有连接

### 连接安全

- 仅允许 WSS（TLS）连接（生产环境）
- 开发环境允许 WS

## 数据模型

### users 表扩展

```sql
ALTER TABLE users ADD COLUMN daemon_key_hash TEXT;
ALTER TABLE users ADD COLUMN daemon_enabled BOOLEAN DEFAULT FALSE;
ALTER TABLE users ADD COLUMN daemon_allowed_paths TEXT DEFAULT '["~/"]';  -- JSON 数组
```

### API 端点

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | `/api/daemon/key` | 生成新的 daemon key（返回明文，仅一次） |
| DELETE | `/api/daemon/key` | 作废当前 key |
| GET | `/api/daemon/status` | 查询 daemon 连接状态（在线/离线/workspace） |
| PUT | `/api/users/me/preferences/runtime.use_daemon` | 启用/禁用本地运行时偏好 |
| GET | `/api/daemon/allowed-paths` | 获取白名单路径列表 |
| PUT | `/api/daemon/allowed-paths` | 更新白名单路径（同步推送到 daemon） |
| WS | `/daemon/connect?key=dk_xxx` | daemon WebSocket 连接端点 |

## 关键流程

### 首次配置流程

```mermaid
sequenceDiagram
    actor User
    participant Web as Web UI
    participant Server as BA Server
    participant Daemon as Local Daemon

    User->>Web: 打开设置 → 本地运行时
    User->>Web: 点击"生成密钥"
    Web->>Server: POST /api/daemon/key
    Server-->>Web: { key: "dk_xxxx" }
    Web-->>User: 显示 key + 启动命令

    User->>Daemon: blade-daemon --backend <url> --key dk_xxxx --workspace ~/proj
    Daemon->>Server: WS /daemon/connect?key=dk_xxxx
    Server->>Server: 验证 key → 关联 user
    Server-->>Daemon: { connected: true }

    User->>Web: 刷新设置页
    Web->>Server: GET /api/daemon/status
    Server-->>Web: { online: true, workspace: "~/proj" }
    Web-->>User: 显示 ● 已连接

    User->>Web: 勾选"新会话使用本地运行时"
    Web->>Server: PUT preferences/runtime.use_daemon = true
```

### 会话执行流程

```mermaid
sequenceDiagram
    participant Web as Web UI
    participant Server as BA Server
    participant Daemon as Local Daemon

    Web->>Server: chat:send "创建一个 hello.py"
    Server->>Server: 检查用户 daemon 偏好 + 在线状态
    Server->>Server: 选择 DaemonSandboxProvider

    Server->>Daemon: { method: "write_file", params: { path: "hello.py", content: "..." } }
    Daemon->>Daemon: 写入 ~/proj/.blade/sessions/<sid>/hello.py
    Daemon-->>Server: { ok: true }

    Server->>Daemon: { method: "execute", params: { command: "python hello.py" } }
    Daemon->>Daemon: 在 ~/proj/.blade/sessions/<sid>/ 下执行
    Daemon-->>Server: { ok: true, result: { exit_code: 0, output: "Hello!" } }

    Server-->>Web: turn:patch (工具结果)
```

### 断线恢复流程

```mermaid
sequenceDiagram
    participant Server as BA Server
    participant Daemon as Local Daemon

    Note over Server,Daemon: daemon 网络中断
    Server->>Server: 心跳超时 → 标记离线
    Server->>Server: 暂停该用户进行中的操作，等待重连

    Note over Daemon: 网络恢复
    Daemon->>Server: WS 重连 /daemon/connect?key=dk_xxxx
    Server->>Server: 验证 → 恢复在线状态
    Server->>Server: 重试暂停的操作
    Server-->>Daemon: 重发挂起的请求
```

## 与现有架构的集成点

| 现有组件 | 变更 | 说明 |
|---------|------|------|
| `core/protocols/execution.py` | 无 | Protocol 已足够抽象，无需修改 |
| `host/sandbox/protocol.py` | 无 | `SandboxProvider` 协议不变 |
| `host/sandbox/` | 新增 `daemon_provider.py` | 新的 `DaemonSandboxProvider` |
| `host/` | 新增 `daemon/` 目录 | `DaemonRegistry` + WebSocket handler |
| `host/_engine_runtime.py` | 修改 | 工厂方法增加 daemon 分支 |
| `host/engine.py` | 修改 | 注入 `DaemonRegistry` |
| `server/` | 新增路由 | `/api/daemon/*` + `/daemon/connect` |
| `web/` 设置对话框 | 修改 | 新增本地运行时配置区域 |
| `web/` stores | 新增 | daemon 状态 store |
| 项目根目录 | 新增 `daemon/` | daemon 独立包 |

## 边界与限制

1. **不支持 DepsInstallProvider**：daemon 环境由用户自行管理，不自动安装依赖
2. **不支持多用户共享 daemon**：一个 daemon 进程只绑定一个用户
3. **不支持 Docker 特有功能**：如端口映射（`SessionPortMapping`）、容器快照、镜像切换
4. **技能执行限制**：`langchain_runner.py` 需要用户本机安装对应 Python 依赖
5. **安全责任转移**：用户运行 daemon 即授权智能体在本机执行命令，安全边界由用户自行把控

## 里程碑

1. **M1 - 基础连接**：daemon CLI + WebSocket 连接 + key 管理 + 前端状态显示
2. **M2 - 命令执行**：`DaemonSandboxProvider` + 命令/文件操作 + 路径映射
3. **M3 - 流式输出**：`StreamingProvider` 实现 + 后台任务
4. **M4 - 稳定性**：断线重连 + 错误处理 + 超时管理 + 集成测试
