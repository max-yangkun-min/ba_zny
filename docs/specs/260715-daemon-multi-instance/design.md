# 技术设计：Daemon 多实例 + Session Runtime 绑定

## 数据模型

### daemon_instances 表（server 层）

```sql
CREATE TABLE daemon_instances (
    id            TEXT PRIMARY KEY,        -- "dmi_" + uuid4hex[:12]
    user_id       TEXT NOT NULL,
    machine_id    TEXT NOT NULL,           -- sha256(hostname|username|MACs)[:12]
    label         TEXT NOT NULL,           -- 显示名称，默认 hostname
    hostname      TEXT,
    os            TEXT,                    -- darwin/linux/windows
    arch          TEXT,                    -- arm64/amd64
    blade_home    TEXT,                    -- daemon 的 ~/.blade 路径
    workspace     TEXT,                    -- --workspace 参数
    allowed_paths TEXT NOT NULL DEFAULT '["~/"]',
    created_at    TEXT NOT NULL,
    last_seen_at  TEXT,
    UNIQUE(user_id, machine_id)
);
```

daemon 连接时按 `(user_id, machine_id)` 做 upsert，不需手工注册。同一用户同一机器只有一条记录。不同 OS 用户（如 userA vs root）在同一台机器上的 machine_id 不同（因为包含 OS 用户名），作为独立实例。

### session_runtime 表（host 层）

```sql
CREATE TABLE session_runtime (
    session_id   TEXT PRIMARY KEY,
    runtime_type TEXT NOT NULL,     -- "sandbox" | "daemon"
    daemon_id    TEXT,              -- FK → daemon_instances.id
    blade_home   TEXT,              -- daemon init_session 返回的真实工作目录
    bound_at     TEXT NOT NULL
);
```

session 创建时写入，创建后不可变。无记录的旧 session 视为 sandbox。

### 密钥

每用户一个，存 `user_preferences` 表（key: `daemon.key`，值如 `dk_a1b2c3d4e5f6a7b8`）。重置作废旧的。

## 模块职责

### server 层

| 模块 | 职责 |
|------|------|
| `daemon_store.py` | daemon_instances CRUD + 密钥管理（verify_key 查 user_preferences） |
| `daemon_registry.py` | 内存连接表 `daemon_id → DaemonConnection`，RPC 发送，`DaemonOfflineError` |
| `socketio_daemon.py` | 纯 WebSocket `/ws/daemon` 端点，鉴权 + upsert 实例 + 消息循环 |
| `routes/daemon.py` | REST API：密钥 POST/DELETE + 实例 GET/PATCH/DELETE + 二进制下载 |

### host 层

| 模块 | 职责 |
|------|------|
| `sessions/runtime_index.py` | session_runtime 表读写（bind/get） |
| `sandbox/daemon_provider.py` | `DaemonSandboxProvider`：通过 WS RPC 执行命令/文件操作，passthrough_paths |
| `_engine_runtime.py` | `_try_create_daemon_provider`：按 session_runtime 记录选 provider |
| `paths.py` | `register_daemon_session_path`：session_id → daemon 展示路径映射 |
| `engine.py` | `ensure_daemon_session_path`：从 DB 加载并注册展示路径 |
| `fork_resume.py` | `_chat` 入口调 `ensure_daemon_session_path`，确保 prompt 构建前注册 |

## 路径体系

daemon session 有两条独立路径，**绝不混用**：

```
server 本地存储路径（不变）          daemon 端展示/执行路径（daemon 报告）
─────────────────────            ─────────────────────────────
workspace/users/<uid>/           C:\Users\test\.blade\
  智能助手工作空间/<sid>/             智能助手工作空间\<sid>\
  ├── history.jsonl  ← server    ├── hello.py  ← daemon 本地文件
  └── .blade/meta    ← server    └── src/      ← daemon 本地文件
```

- `sandbox_workspace_for_session()` → 本地存储路径（heal_session_layout 等用）
- `_container_workspace_path_for_host_workspace()` → 按 session_id 查 `_daemon_session_paths` 返回展示路径
- `DaemonSandboxProvider.passthrough_paths=True` → Sandbox 层原样透传路径给 daemon

## API

### 密钥

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | `/api/daemon/key` | 生成新密钥（返回明文） |
| DELETE | `/api/daemon/key` | 作废密钥 |

### 实例

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/daemon/instances` | 列出所有实例（含密钥 + 在线状态） |
| PATCH | `/api/daemon/instances/{id}` | 改名 / 修改白名单 |
| DELETE | `/api/daemon/instances/{id}` | 删除离线实例（在线时 409） |

### Session 创建

`POST /api/sessions` 新增字段：
- `runtime_type`: `"sandbox"` | `"daemon"`（默认取 `runtime.default` 偏好）
- `daemon_id`: daemon 实例 ID（runtime_type=daemon 时必填）

创建时校验 daemon 在线 → 调 `init_session` RPC → 存 session_runtime 绑定。

## 关键决策

- **D-01**: 一个用户可有多个 daemon 实例（自动注册，不手工创建）
- **D-02**: session 创建时绑定 runtime，创建后不可变
- **D-03**: daemon 断线时工具报错暂停，不回退到 sandbox
- **D-04**: 新建 session 时 daemon 离线则拒绝创建
- **D-05**: machine_id 包含 OS 用户名，区分同一机器不同用户
- **D-06**: 路径由 daemon init_session RPC 报告，server 不做拼接
