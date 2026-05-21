# 技术设计文档

## 1. 架构概览

API key 体系跨四层落地：

```mermaid
flowchart LR
    UI[Web Dialog<br/>ApiKeysDialog.tsx] -->|REST /api/user/api-keys/*| Routes[FastAPI Route<br/>routes/api_keys.py]
    Routes --> Store[ApiKeyStore<br/>server/api_keys.py]
    Store --> DB[(SQLite<br/>.sessions.db<br/>user_api_keys 表)]

    Client[第三方脚本<br/>Authorization: Bearer sk-blade-...] --> MW[ApiKeyAuthMiddleware<br/>app.py 注册]
    MW -->|hash 查表| Store
    MW -->|注入 user 到 request.state| ExistingRoutes[现有 /api/* 路由<br/>零改动]
    ExistingRoutes -->|Depends get_current_user_id| Engine
```

核心策略：复用现有 `request.state` 注入约定，让现有所有依赖注入函数（`get_current_user_id`、`get_current_auth`、`get_current_user`）零改动地从 API key 鉴权得到用户，避免侵入每一个路由。

## 2. 技术栈与选型

| 层 | 选型 | 说明 |
|---|---|---|
| 数据库 | 复用现有 `.sessions.db` SQLite | 在 `UserDB._ensure_schema()` 中追加建表语句 |
| Hash 算法 | `hashlib.sha256` | key 是 192 bit 随机熵，sha256 即可抗暴力破解；无需 bcrypt（bcrypt 慢，会拖累每次 API 调用） |
| key 随机源 | `secrets.token_urlsafe(24)` | 输出 32 字符 base64url，约 192 bit 熵 |
| 后端框架 | FastAPI + Starlette middleware | 与现有鉴权链路一致 |
| 前端 dialog | Radix UI + Tailwind（沿用 `MemoryCreateDialog` 模式） | 不引入新依赖 |
| 前端数据获取 | TanStack Query（mutations + invalidate） | 与现有 memory / session 一致 |
| 剪贴板 | `copyToClipboard` 工具 + `sonner` toast | 复用现有实现 |

不引入新的 Python 或 npm 依赖。

## 3. 数据库设计

在 `server/auth.py` 的 `UserDB._ensure_schema()` 末尾追加：

```sql
CREATE TABLE IF NOT EXISTS user_api_keys (
    id           TEXT PRIMARY KEY,                  -- uuid4 hex
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,                     -- 用户给的名字
    key_hash     TEXT NOT NULL UNIQUE,              -- sha256(key) 的 hex
    key_prefix   TEXT NOT NULL,                     -- 例如 "sk-blade-abc12345" (前 16 字符)
    key_suffix   TEXT NOT NULL,                     -- 例如 "xy12" (后 4 字符)
    created_at   TEXT NOT NULL,                     -- ISO8601 UTC
    last_used_at TEXT,                              -- ISO8601 UTC，可空
    revoked_at   TEXT                               -- ISO8601 UTC，撤销后写入；为空表示仍然有效
);

CREATE INDEX IF NOT EXISTS idx_user_api_keys_user
    ON user_api_keys(user_id, revoked_at);

CREATE INDEX IF NOT EXISTS idx_user_api_keys_hash
    ON user_api_keys(key_hash) WHERE revoked_at IS NULL;
```

- 用 `revoked_at` 软删而不是物理删，便于后续审计且不破坏外键。
- `key_prefix` / `key_suffix` 用于列表 masked 展示，不参与查询。
- `idx_user_api_keys_hash` 是部分索引，确保 Bearer 鉴权 O(log N) 命中且只扫活 key。

每用户活跃 key 上限（20 个）在应用层判定，不写约束。

## 4. 后端模块设计

### 4.1 新增 `server/api_keys.py`

封装 `ApiKeyStore`，依赖现有 `UserDB` 共用的 SQLite 连接管理方式（参考 `auth.py` 的 `_connect()` 模式）。对外暴露：

```python
class ApiKeyStore:
    def __init__(self, db_path: Path) -> None: ...

    def create(self, user_id: str, name: str) -> tuple[ApiKeyRecord, str]:
        """生成并落库；返回 record + 一次性明文 key。
        若用户活跃 key >= MAX_KEYS_PER_USER (20) 抛 ApiKeyQuotaExceeded。
        """

    def list_active(self, user_id: str) -> list[ApiKeyRecord]: ...

    def rename(self, user_id: str, key_id: str, new_name: str) -> ApiKeyRecord:
        """更新名称；仅当 key 属于该用户且未撤销才成功。"""

    def revoke(self, user_id: str, key_id: str) -> None: ...

    def lookup_by_plaintext(self, plaintext_key: str) -> ApiKeyRecord | None:
        """sha256 查表；未命中或已撤销返回 None。"""

    def touch_last_used(self, key_id: str, when: datetime) -> None:
        """更新 last_used_at；不抛异常。"""
```

`ApiKeyRecord` 是 dataclass，包含除 hash 外的全部字段。`lookup_by_plaintext` 内部计算 `sha256(plaintext).hexdigest()` 后查表。

**last_used 写合并**：在 middleware 内维护一个进程内字典 `{key_id: latest_ts}`，每次请求只更新内存；后台 5 秒间隔的协程把累积更新批量 flush 到 SQLite。这样高并发下不会每次请求都触发 IO，且数据库写入 worst-case 5 秒滞后可接受。

### 4.2 新增 `server/api_key_middleware.py`

Starlette `BaseHTTPMiddleware`：

1. 仅处理路径以 `/api/` 开头的请求；其他请求直接 `call_next`。
2. 跳过白名单：`/api/auth/login`, `/api/auth/oauth/*`, `/api/auth/logout`, `/api/healthz`, `/api/version` —— 这些是登录类或公开接口。
3. 读取 `Authorization` header；若不是 `Bearer sk-blade-` 开头则放行（继续走 cookie 鉴权）。
4. 取 token，调 `ApiKeyStore.lookup_by_plaintext()`；若返回 None，直接返回 401 JSON `{"error":"invalid api key"}`，**不调 `call_next`**。
5. 命中后取出 `user_id`，从 `UserDB.get_user()` 加载完整 User 对象。
6. 把 `(user, token=None, source="api_key")` 注入 `request.state`，字段名与 blade-auth-client SDK 保持一致（`blade_auth_user`、`blade_auth_token`），让 `deps.py` 的 `authenticate_request()` 优先识别 API key 来源。
7. 标记 `key_id` 到 `request.state.api_key_id`；中间件 `call_next` 后无论成败都把 `(key_id, now)` 写入 last_used 合并队列。

### 4.3 修改 `server/deps.py`

`authenticate_request()` 增加优先级：

```python
def authenticate_request(request: Request) -> AuthInfo:
    if getattr(request.state, "blade_auth_user", None) is not None:
        # 已被 ApiKeyAuthMiddleware 注入，直接返回
        return AuthInfo(user=request.state.blade_auth_user,
                        token=None, source="api_key")
    # 原有 blade-auth-client cookie 流程不变
    ...
```

**冲突处理**：如果 middleware 检测到请求同时携带 cookie 和 API key，先按 API key 解析；后续 `get_current_user_id` 路径不再走 cookie 解析，所以二者不一致时以 API key 为准（满足需求 5.3）。如果 API key 解析失败，已直接 401 返回，不会走到 cookie 解析。

### 4.4 新增 `server/routes/api_keys.py`

`APIRouter(prefix="/api/user/api-keys", tags=["api-keys"])`，所有路由依赖 `Depends(get_current_user_id)`：

| 方法 | 路径 | 入参 | 出参 |
|---|---|---|---|
| GET | `/` | — | `list[ApiKeyPublic]` |
| POST | `/` | `{name: str}` | `{key: ApiKeyPublic, plaintext: str}` |
| PATCH | `/{key_id}` | `{name: str}` | `ApiKeyPublic` |
| DELETE | `/{key_id}` | — | `204` |

`ApiKeyPublic` 是 Pydantic model，字段：`id, name, masked, created_at, last_used_at`，其中 `masked` 由后端拼接 `f"{key_prefix}...{key_suffix}"`。

在 `app.py` 的 `include_router` 处注册。

### 4.5 修改 `server/auth.py`

`UserDB._ensure_schema()` 末尾追加上一节的 SQL；不引入新模块以避免循环依赖。`ApiKeyStore` 在 `init_deps()` 中实例化并由 `get_api_key_store` Depends 暴露。

### 4.6 修改 `server/app.py`

```python
# SessionMiddleware 之后、CORSMiddleware 之前
app.add_middleware(ApiKeyAuthMiddleware, store=api_key_store)
```

并启动一个 `lifespan` 内的后台任务 `_flush_last_used_loop()`，5 秒一次把内存合并的 last_used_at 批量 commit。

## 5. 前端模块设计

### 5.1 新增 `web/packages/core/src/api/api-keys.ts`

```ts
export interface ApiKeyPublic {
  id: string
  name: string
  masked: string
  created_at: string
  last_used_at: string | null
}

export interface ApiKeyCreateResponse {
  key: ApiKeyPublic
  plaintext: string
}

export async function listApiKeys(): Promise<ApiKeyPublic[]>
export async function createApiKey(name: string): Promise<ApiKeyCreateResponse>
export async function renameApiKey(id: string, name: string): Promise<ApiKeyPublic>
export async function deleteApiKey(id: string): Promise<void>
```

在 `web/packages/core/src/index.ts` 添加 `export * as apiKeysApi from "./api/api-keys"`。

### 5.2 新增 `web/apps/web/src/components/settings/ApiKeysDialog.tsx`

单一文件实现完整 dialog（创建 + 列表 + 重命名 + 删除）：

- 顶部"创建新 key"按钮 → 切换到 inline 创建表单（输入名称 + 提交）
- 创建成功后切换到"一次性密钥展示态"，包含：
  - 高亮区域显示完整 key（等宽字体）
  - "复制"按钮（成功后 toast + 图标 2 秒内变 ✓）
  - "我已保存，关闭"按钮 → 回到列表态并 invalidate query
- 列表态：
  - TanStack `useQuery(['api-keys'], listApiKeys)`
  - 每行：名称（可点击进入 inline 编辑）、masked key、创建时间（相对时间）、最近使用、删除图标
  - 删除点击 → 嵌入式确认条（不弹二级 dialog，节省层级）
- 空状态文案：「还没有 API key，点击上方按钮创建一个」

复用 `MemoryCreateDialog.tsx` 的 fixed overlay + 卡片 + 关闭按钮结构。

### 5.3 修改 `web/apps/web/src/components/layout/HeaderActions.tsx`

在现有 popover 菜单的"设置"和"我的记忆"之间插入新菜单项：

```tsx
<button onClick={() => { setMenuOpen(false); setApiKeysOpen(true) }}>
  API Keys
</button>
```

在组件根部 render：

```tsx
<ApiKeysDialog open={apiKeysOpen} onOpenChange={setApiKeysOpen} />
```

## 6. 测试策略

### 6.1 后端

- **`tests/test_api_key_store.py`**：`ApiKeyStore` 单元测试
  - create 正确生成 sk-blade- 前缀 + 32 字符
  - 同样的明文 key sha256 一致；存表后 `lookup_by_plaintext` 命中
  - 已 `revoke` 的 key 再 `lookup_by_plaintext` 返回 None
  - 配额：第 21 次创建抛 `ApiKeyQuotaExceeded`
  - 跨用户：A 的 key_id 用 B 调 `rename` / `revoke` 抛 `ApiKeyNotFound`

- **`tests/test_api_key_middleware.py`**：使用 FastAPI TestClient
  - Bearer 合法 key → 200，请求内 `current_user.id` 等于 key 持有人
  - Bearer 不存在 key → 401，错误体 `invalid api key`
  - Bearer 已撤销 key → 401，错误体 `api key revoked`
  - 同时携带 cookie（A）和 Bearer（B）→ 以 Bearer 为准
  - 白名单路径 `/api/auth/login` 不走 API key 鉴权
  - 调一次后 `last_used_at` 在 6 秒内更新（强制 flush 测试）

- **`tests/test_api_keys_route.py`**：路由层
  - POST → 返回 plaintext 与列表中 masked 一致
  - GET → 列表按创建时间倒序
  - PATCH → 更新 name；空 name 返回 422
  - DELETE → 后续 GET 不再出现该 key
  - 未登录调用任意 → 401

### 6.2 前端

- 不新增 e2e；UI 行为通过手动验证（CLAUDE.md 项目约定）。
- 验证清单：创建一次性展示能复制；列表能重命名；删除确认；空状态正确；toast 出现。

## 7. 安全考虑

| 风险 | 缓解 |
|---|---|
| key 泄露后无法 rotate | 用户可以随时 revoke + 重建；列表展示最近使用时间帮助识别异常活跃 key |
| 数据库泄露 | 只存 sha256，逆向 192-bit 熵不可行；前缀/后缀仅 20 字符不足以恢复原 key |
| 日志泄露 | `ApiKeyAuthMiddleware` 收到 Bearer 后不日志原始 token；FastAPI access log 默认不打 header，但需要在 `routes/api_keys.py` 的 POST 响应序列化处确认不被 `logger.info(payload)` 顺手打印 |
| Header 注入 | `Authorization` 仅按 `Bearer sk-blade-` 前缀严格匹配，其他格式回落到 cookie 流程 |
| 用户存在性嗅探 | 401 错误体只区分"invalid" 与 "revoked"，不暴露用户是否存在 |
| 配额绕过 | 配额检查走 SQL `COUNT(*) WHERE revoked_at IS NULL`，无 race condition 风险（FastAPI 单进程内串行；多进程下偶有越界一两个不构成安全问题） |
| 暴力枚举 | 192-bit 熵 + sha256，纯枚举不可行；额外的 rate limit 不在 v1 范围 |

## 8. 关键决策与未来扩展点

- **不分 scope**：v1 等同用户身份。后续若需要 read-only key，可加 `scopes` TEXT 列存 JSON 数组，middleware 校验。
- **不设过期**：后续若要加，只需 nullable `expires_at` 列 + middleware 检查。
- **不支持组织/团队 key**：当前没有 org 概念，未来如果有再加 `org_id` 列与单独路由。
- **last_used 5 秒合并**：足够支撑统计；若未来需要精确审计，再引入独立 `api_key_audit_log` 表。
