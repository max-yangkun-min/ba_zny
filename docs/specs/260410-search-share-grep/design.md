# 技术设计

## 架构概览

三个功能独立实现，无相互依赖：

1. **Brave Search 工具** — 新增 `SearchToolProvider`，条件注册
2. **Session 分享** — SessionIndex 加 `shared` 字段 + 前后端访问控制调整
3. **Grep 增强** — 底层替换为 subprocess 调用 ripgrep（`rg`），fallback 纯 Python

## 功能 1：Brave Search 工具

### 设计

新增 `SearchToolProvider`（`host/src/blade_agent/host/tool_host/search.py`），提供两个工具：

| 工具名 | Brave API | 用途 |
|--------|-----------|------|
| `WebSearch` | `GET /res/v1/web/search?q=...` | 返回搜索结果列表（标题、摘要、URL） |
| `WebFetch` | `GET /res/v1/web/search?q=...&summary=1` | 返回搜索结果 + AI 摘要（如果可用） |

**关键设计决策**：
- 不使用已 deprecated 的 Summarizer API，统一用 `web/search` 端点
- `WebFetch` 通过 `summary=1` 参数请求 AI 摘要，如果账户 plan 不支持或无摘要可用，降级返回搜索结果
- 认证头：`X-Subscription-Token: {api_key}`
- `count` 参数：上限 20（Brave API 限制），超出自动截断

**条件注册**：在 `Engine._register_builtin_providers()` 中检查 `os.environ.get("BRAVE_SEARCH_API_KEY")`，有值时注册。

**API 调用**：使用项目已有的 `httpx` 发送请求。

### 需要修改/新建的文件

| 操作 | 文件 |
|------|------|
| 新建 | `host/src/blade_agent/host/tool_host/search.py` |
| 修改 | `host/src/blade_agent/host/tool_host/__init__.py`（导出） |
| 修改 | `host/src/blade_agent/host/engine.py`（条件注册） |

### ToolSpec 定义

```python
# WebSearch
ToolSpec(
    name="WebSearch",
    display_name="网络搜索",
    description="搜索互联网获取最新信息。返回搜索结果的标题、摘要和链接。",
    parameters={
        "type": "object",
        "properties": {
            "query": {"type": "string", "description": "搜索关键词"},
            "count": {
                "type": "integer",
                "description": "返回结果数量，1-20，默认 5",
                "default": 5,
            },
        },
        "required": ["query"],
    },
)

# WebFetch
ToolSpec(
    name="WebFetch",
    display_name="网页摘要",
    description="获取指定查询的深度搜索结果和 AI 摘要。适合需要深入了解某个主题时使用。",
    parameters={
        "type": "object",
        "properties": {
            "query": {"type": "string", "description": "查询内容"},
        },
        "required": ["query"],
    },
)
```

### 响应格式

**WebSearch 输出**：
```json
[
  {"title": "...", "url": "...", "description": "..."},
  ...
]
```

**WebFetch 输出**：
```json
{
  "summary": "AI 生成的摘要内容（如果可用）",
  "results": [
    {"title": "...", "url": "...", "description": "..."}
  ]
}
```
- `summary` 为 `null` 时表示无 AI 摘要可用（账户不支持或查询无结果）

### 错误处理

- 网络错误 / HTTP 非 2xx → `ToolResult(output="搜索失败: {detail}", is_error=True)`
- `count` 超过 20 → 自动截断为 20，不报错

---

## 功能 2：Session 分享

### 数据库变更

SessionIndex 的 `sessions` 表新增 `shared` 列：

```sql
ALTER TABLE sessions ADD COLUMN shared INTEGER NOT NULL DEFAULT 0;
```

通过 `_ensure_column("shared", "INTEGER NOT NULL DEFAULT 0")` 实现渐进式迁移。

同步更新：
- `_SELECT_COLUMNS` 追加 `shared`
- `_row_to_info()` 解析 `shared` 字段（`bool(row[8])`）
- `create()` INSERT 语句无需变更（默认 0）
- 新增 `update_shared(session_id, shared: bool)` 方法

`SessionInfo` dataclass 新增字段：`shared: bool = False`

### 后端 API

| 方法 | 端点 | 认证 | 功能 |
|------|------|------|------|
| PATCH | `/api/sessions/{session_id}/sharing` | JWT（owner only） | 设置 `shared` 状态 |

请求体：`{ "shared": true/false }`
响应体：`{ "shared": true/false }`

### 访问控制变更

新增 `_get_readable_session(engine, session_id, user_id)` 函数：
- owner → 允许
- 非 owner + `session.shared == True` → 允许，返回 session
- 非 owner + `session.shared == False` → 403

**共享页面的最小数据面**（使用 `_get_readable_session`）：
- `GET /api/sessions/{session_id}` — session 详情（返回增加 `viewer_role` 字段）
- `GET /api/sessions/{session_id}/messages` — 历史消息
- `GET /api/sessions/{session_id}/tasks` — 任务列表

**写操作 + 敏感读操作**（继续使用 `_get_owned_session`）：
- `DELETE`、`POST /rewind`、`POST /checkout`、`POST /switch-branch`
- `/checkpoints`（含操作性数据）
- `/background-tasks`、`/background-tasks/{id}`
- `/ls/{dir}`、`/files/{path}`（workspace 文件访问）
- 文件上传/写入

**Session 详情 API 响应增加 `viewer_role` 字段**：
```python
def _session_to_dict(session, user_id):
    d = {...existing fields...}
    d["shared"] = session.shared
    d["viewer_role"] = "owner" if session.user_id == user_id else "viewer"
    return d
```

### Socket.IO 变更

`_require_session_owner` 改为 `_require_session_access`：
- owner → 允许
- 非 owner + `session.shared == True` → 允许（只读订阅）
- 否则 → 拒绝

`chat:send` 保持 owner-only 检查不变。

**owner 关闭分享后的处理**：暂不主动踢出已订阅的 viewer（复杂度高），后续 REST 请求会返回 403，前端据此退出页面。

### 前端变更

**路由**：使用当前已有的 `/chat/:sessionId` 路由，不新建路由。分享链接就是 `/chat/{session_id}`。

**Schema**（`web/packages/core/src/schemas/session.ts`）：
```typescript
// SessionInfo 增加字段
"shared?": "boolean",
"viewer_role?": "'owner' | 'viewer'",
```

**API**（`web/packages/core/src/api/sessions.ts`）：
- 新增 `updateSharing(sessionId: string, shared: boolean): Promise<{ shared: boolean }>`

**Session Store**：
- 新增 `toggleSharing(sessionId: string)` 方法

**UI 变更**：
- Session 详情区域添加"分享"开关（仅 owner 可见）
- 分享开启时显示可复制的 session URL
- `viewer_role === "viewer"` 时：
  - 隐藏消息输入框
  - 隐藏 AskUserQuestion 回答区域
  - 隐藏计划确认按钮
  - 隐藏历史回溯面板的操作按钮（rewind/checkout）
  - 禁用所有会触发 `chat:send` 的交互
- 非 owner 打开 `/chat/{id}` 时，前端先调 `GET /api/sessions/{id}` 判断是否可读，而非依赖本地 sessions 列表

### 需要修改/新建的文件

| 操作 | 文件 |
|------|------|
| 修改 | `host/src/blade_agent/host/sessions/index.py`（schema + CRUD） |
| 修改 | `server/src/blade_agent/server/routes/sessions.py`（API + 访问控制） |
| 修改 | `server/src/blade_agent/server/socketio_handlers.py`（订阅权限） |
| 修改 | `web/packages/core/src/schemas/session.ts`（类型） |
| 修改 | `web/packages/core/src/api/sessions.ts`（API client） |
| 修改 | `web/packages/core/src/stores/session-store.ts`（store 方法） |
| 修改 | 前端 chat 页面组件（只读态 + 分享开关） |

---

## 功能 3：Grep 增强

### 技术选型变更

放弃 Python ripgrep 绑定库（包名/API 不确定），改为：
- 优先：通过 `asyncio.create_subprocess_exec` 调用系统 `rg` 命令，解析 JSON 输出（`rg --json`）
- Fallback：当 `rg` 不可用时（`shutil.which("rg")` 返回 None），使用当前纯 Python 实现

### 变更点

1. **Sandbox.grep()**（`host/src/blade_agent/host/sandbox/sandbox.py`）：
   - 新增 `_grep_ripgrep()` 方法：调用 `rg --json --fixed-strings --glob '!.*' pattern path`
   - 新增 `_grep_python()` 方法：当前纯 Python 实现（重命名）
   - `grep()` 根据 `shutil.which("rg")` 自动选择实现
   - 新增 `include_hidden: bool = False` 参数
     - `False`（默认）：ripgrep 加 `--glob '!.*'`；Python fallback 跳过 `.` 开头的路径
     - `True`：ripgrep 加 `--hidden`；Python fallback 不跳过
   - **隐藏路径触发规则**：当 `path` 参数本身是隐藏路径（如 `.github`）时，自动设置 `include_hidden=True`

2. **FileToolProvider.Grep**（`host/src/blade_agent/host/tool_host/file_ops.py`）：
   - 结果格式保持数组不变（避免 breaking change），但在数组前面加一行文本说明搜索路径：
     ```
     搜索路径: src/
     [{"path": "...", "line_number": 42, "line": "..."}]
     ```
   - ToolSpec description 更新，说明默认忽略隐藏文件
   - 不暴露 `include_hidden` 参数给 LLM（由路径自动推断）

3. **LocalExecutionRuntime.grep()**（`host/src/blade_agent/host/execution/local.py`）：
   - 签名不变，内部由 Sandbox 自动处理

4. **FileSystem.grep() 协议签名不变**（避免跨模块影响）

### 需要修改/新建的文件

| 操作 | 文件 |
|------|------|
| 修改 | `host/src/blade_agent/host/sandbox/sandbox.py`（grep 实现替换） |
| 修改 | `host/src/blade_agent/host/tool_host/file_ops.py`（结果格式 + ToolSpec） |

---

## 测试策略

| 功能 | 测试方式 |
|------|---------|
| Brave Search | 单元测试：mock httpx 验证 API 调用和错误处理；集成测试：检查无 API key 时不注册 |
| Session 分享 | 单元测试：SessionIndex shared 字段 CRUD；API 测试：owner/shared-viewer/stranger 三种角色的访问控制 |
| Grep 增强 | 单元测试：隐藏文件过滤、search_path 输出；对比测试：ripgrep vs Python fallback 结果一致性 |

## 安全考虑

- **Brave API Key**：仅在服务端使用，不暴露给前端或 Agent 输出
- **Session 分享**：分享的 session 仍需登录才能查看。非 owner 只有最小读权限（消息 + 任务），不能访问 workspace 文件。`_session_to_dict` 中 `viewer_role` 通过服务端计算，不暴露 user_id 给 viewer
- **Grep 路径安全**：`Sandbox.resolve_path()` 的越界防护不变，ripgrep 搜索路径同样受限于 workspace 内
- **分享链接安全**：分享链接不包含 JWT token，只是普通的 session URL。文件预览等需要 query token 的功能对 viewer 不可用
