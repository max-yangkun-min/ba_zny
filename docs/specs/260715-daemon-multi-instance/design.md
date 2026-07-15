# 技术设计：Daemon 多实例 + Session Runtime 绑定

## 数据模型

### 新增表：daemon_instances（server 层）

```sql
CREATE TABLE daemon_instances (
    id          TEXT PRIMARY KEY,          -- "dmi_" + uuid4hex[:12]
    user_id     TEXT NOT NULL,
    key         TEXT NOT NULL UNIQUE,      -- "dk_" + token_hex(8)，明文存储
    label       TEXT NOT NULL,             -- 用户可改名，默认 hostname
    hostname    TEXT,                      -- daemon 上报
    blade_home  TEXT,                      -- daemon 上报的 ~/.blade 路径
    workspace   TEXT,                      -- daemon 上报的 --workspace 路径
    allowed_paths TEXT NOT NULL DEFAULT '["~/"]',  -- JSON 数组
    created_at  TEXT NOT NULL,
    last_seen_at TEXT,                     -- 最后心跳时间
    revoked_at  TEXT                       -- 非 NULL = 已作废
);
CREATE INDEX idx_daemon_instances_user ON daemon_instances(user_id);
CREATE INDEX idx_daemon_instances_key ON daemon_instances(key) WHERE revoked_at IS NULL;
```

### 新增表：session_runtime（host 层）

```sql
CREATE TABLE session_runtime (
    session_id   TEXT PRIMARY KEY,         -- 1:1 绑定 sessions.id
    runtime_type TEXT NOT NULL,            -- "sandbox" | "daemon"
    daemon_id    TEXT,                     -- FK → daemon_instances.id（sandbox 时 NULL）
    blade_home   TEXT,                     -- 快照 daemon 的 blade_home
    bound_at     TEXT NOT NULL
);
```

### 删除的列（users 表）

从 `AuthUser` 移除：`daemon_key_hash`、`daemon_enabled`、`daemon_allowed_paths`

用户偏好 `runtime.default` 存 user_preferences 表（值为 `"sandbox"` 或 `"dmi_xxx"`）。

## 模块职责

### server 层

| 文件 | 改动 |
|------|------|
| `db_models.py` | 新增 `DaemonInstanceRow`，删除 `AuthUser` 的 3 个 daemon 列 |
| `daemon_keys.py` → `daemon_store.py` | 重命名，CRUD 改为操作 `daemon_instances` 表 |
| `daemon_registry.py` | key 从 `user_id → conn` 改为 `daemon_id → conn`，增加 `get_user_daemons(user_id)` |
| `routes/daemon.py` | API 改为实例级 CRUD，见下方 |
| `socketio_daemon.py` | WS 握手通过 key 查 `daemon_instances` 拿到 `daemon_id + user_id` |
| Alembic 迁移 | 创建 `daemon_instances` 表，删 `users` 的 3 列 |
| `deps.py` | `DaemonKeyStore` → `DaemonStore`，注册和 getter 更新 |

### host 层

| 文件 | 改动 |
|------|------|
| `db_models.py` | 新增 `SessionRuntimeRow` |
| `sessions/index.py` | 新增 `SessionRuntimeIndex` 类（或直接在 `SessionIndex` 里加方法） |
| `_engine_runtime.py` | `_create_sandbox_provider` 按 `session_runtime` 记录选择 provider |
| `_engine_session_create.py` | `create_session` 接收 `runtime_type` + `daemon_id`，写 `session_runtime` |
| `sandbox/daemon_provider.py` | 构造参数从 `user_id` 改为 `daemon_id` |
| `paths.py` | `register_daemon_workspace_root` 不变 |

### web 层

| 文件 | 改动 |
|------|------|
| `RuntimePanel.tsx` | 从单 daemon 改为 daemon 列表 + 选中默认 |
| `sessions.ts`（agent-kit） | `CreateSessionRequest` 加 `runtime_type` + `daemon_id` |
| `session.ts`（schemas） | `SessionInfo` 加 `runtime_type` + `daemon_id` |

## API 设计

### daemon 实例管理

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | `/api/daemon/instances` | 注册新 daemon 实例，返回 `{id, key}` |
| GET | `/api/daemon/instances` | 列出当前用户所有 daemon 实例（含在线状态） |
| PATCH | `/api/daemon/instances/{id}` | 修改 label / allowed_paths |
| DELETE | `/api/daemon/instances/{id}` | 作废实例（设 revoked_at） |

### daemon 实例详情响应

```json
{
  "id": "dmi_a1b2c3d4e5f6",
  "key": "dk_1234567890abcdef",
  "label": "我的 MacBook",
  "hostname": "MacBook-Pro.local",
  "blade_home": "/Users/test/.blade",
  "workspace": "/Users/test/projects",
  "online": true,
  "allowed_paths": ["~/"],
  "created_at": "2026-07-15T10:00:00Z",
  "last_seen_at": "2026-07-15T14:30:00Z"
}
```

### 默认运行时

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/user/preferences/runtime.default` | 获取默认运行时（已有 preference API） |
| PUT | `/api/user/preferences/runtime.default` | 设置默认（值为 `"sandbox"` 或 `"dmi_xxx"`） |

### session 创建变更

`POST /api/sessions` 的 `CreateSessionRequest` 新增可选字段：

```python
runtime_type: Literal["sandbox", "daemon"] | None = None  # 默认取用户偏好
daemon_id: str | None = None  # runtime_type=daemon 时必填
```

## 核心流程变更

### session 创建流程

```
POST /api/sessions {runtime_type: "daemon", daemon_id: "dmi_xxx"}
  → 校验 daemon_id 属于当前用户 + 未作废
  → 校验 daemon_id 在线（DaemonRegistry.is_online）
  → 若离线 → 400 "daemon <label> 当前离线，请先启动"
  → engine.create_session(..., runtime_type="daemon", daemon_id="dmi_xxx")
    → session_manager.create_session(...)
    → session_runtime 表写入 {session_id, runtime_type, daemon_id, blade_home}
    → register_user_home(user_id, blade_home)
    → register_daemon_workspace_root(blade_home)
```

### sandbox provider 选择流程

```
_create_sandbox_provider(session_dir, session_id)
  → 查 session_runtime 表
  → 无记录 → 视为 sandbox → DockerSandboxProvider
  → runtime_type = "sandbox" → DockerSandboxProvider
  → runtime_type = "daemon"
    → daemon_registry.get(daemon_id)
    → 在线 → DaemonSandboxProvider(daemon_id=daemon_id, ...)
    → 离线 → 抛 DaemonOfflineError（工具调用返回明确错误）
```

### DaemonRegistry 改造

```
现在:  _connections: dict[str, DaemonConnection]      # user_id → conn
改后:  _connections: dict[str, DaemonConnection]      # daemon_id → conn
       _user_daemons: dict[str, set[str]]             # user_id → {daemon_id, ...}

register(daemon_id, ws, ...) → conn
unregister(daemon_id)
get(daemon_id) → conn | None
is_online(daemon_id) → bool
get_user_online_daemons(user_id) → list[daemon_id]
```

## Alembic 迁移策略

一个新迁移（`down_revision = "d1a2b3c4e5f6"`）：
1. 创建 `daemon_instances` 表
2. 若 `users.daemon_key_hash` 非空，迁移数据到 `daemon_instances`（单实例 → 一行记录）
3. 删除 `users` 的 3 个 daemon 列

`session_runtime` 表在 host 层，走 SQLite `create_all` 或同一条 Alembic 迁移链（因为共享 Base.metadata）。
