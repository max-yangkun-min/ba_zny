> 会话模板机制及旧字段已退出；本文相关描述仅为历史设计，当前身份与升级方案见 [退出设计](../261012-remove-session-template-fields/design.md)。

# 技术设计

## 架构概览

涉及三层（后端 → 传输层 → 前端），任何一项功能都遵循同一改造路径：

```
SessionIndex (SQLite)        ──┐
JsonlHistoryStore (JSONL)    ──┤
                               │
   ▼                           │
SessionManager  ◄──────────────┘
   ▼
Engine (host)
   ▼
routes/sessions.py (server)
   ▼  REST
@agent/core api/sessions.ts
   ▼
session-store.ts (zustand) + TanStack Query
   ▼
HomeSidebar.tsx (web)
```

只在必要的最小范围内修改既有文件。Schema 用 `ALTER TABLE` 兜底迁移，符合 `_ensure_column` 既有模式。

## 数据模型

### 1. SessionIndex 新增列

向 `sessions` 表加一列：

```sql
ALTER TABLE sessions ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN pinned_at TEXT;
```

- `is_pinned`：0/1。SQLite 没有 BOOL，沿用既有 `shared INTEGER` 风格。
- `pinned_at`：置顶时间 ISO 字符串；取消置顶时清空。用于在置顶组内按"最近置顶时间倒序"展示，不与 `updated_at` 耦合（这样新发一条消息的置顶项不会跳来跳去）。

`SessionInfo` 同步增加 `is_pinned: bool = False` 字段，加进 `_SELECT_COLUMNS` 与 `_row_to_info`。

### 2. List 排序变化

`SessionIndex.list()` 的 ORDER BY 改为：

```sql
ORDER BY is_pinned DESC, pinned_at DESC, created_at DESC
```

注意：仍按 `created_at` 而不是 `updated_at`，与既有逻辑保持一致；`pinned_at` 仅作为置顶组内的二级排序。

### 3. 新增方法

`SessionIndex.set_pinned(session_id: str, pinned: bool) -> SessionInfo | None`：原子更新 `is_pinned` 与 `pinned_at`。返回更新后的 `SessionInfo`，便于 Server 路由直接返回。

## 后端搜索策略

### 设计原则

> 标题搜索极便宜（SQL LIKE）；消息内容搜索要打开磁盘上的 JSONL，必须有边界。

把搜索拆为两阶段：

**阶段 1（必做）—— 标题模糊匹配**：在 `SessionIndex.list()` 上扩展 `q` 参数，对 `intent` 做大小写不敏感的 `LIKE %q%`。这一步直接在 SQL 里完成，不会拖慢现有 list。

**阶段 2（按需做）—— 历史消息扫描**：阶段 1 命中后若已经够 `limit`，就不进入阶段 2；否则从"未命中阶段 1 的剩余候选"中按 `updated_at DESC` 拉一批（最多 `CONTENT_SCAN_CANDIDATE_CAP = 200` 条，且仅限当前 user_id），逐条打开 JSONL，流式读 + json.loads 一行行解析，遇到 `kind in MESSAGE_BEARING_KINDS` 时调用 `_extract_text(content)` 提取纯文本，命中即纳入并 `break` 当前文件。

边界与防呆：

- 单个 JSONL 最多扫描 `CONTENT_SCAN_BYTES_PER_SESSION = 2 * 1024 * 1024`（2 MB）。超过这个量级的会话主要是工具调用产物，标题命中已经够用。
- 关键词 `q` 转 `lower()` 后做包含匹配；空字符串/纯空白等同于不传 `q`。
- 工具结果（`__FILE__:` 引用）不解外部文件，避免 N+1 IO。
- 若两阶段加起来仍超过 `limit + offset`，按 `updated_at DESC` 截断；若不足 `limit`，下一页继续走两阶段。
- `count_sessions(q=...)` 单独实现：标题命中走 SQL `COUNT(*)`，内容命中累加阶段 2 的实际命中数；或者直接复用阶段 1 + 2 的结果数，再加上"未扫描候选"的标志（`has_more`）。**第一版只返回阶段 1 的精确 count，再加上一个 `content_match_truncated: bool` 字段告诉前端"还有未扫描的候选"**——避免做昂贵的全量 COUNT。

### 实现位置

新增 helper 文件 `host/src/blade_agent/host/sessions/_session_search.py`（保持 `index.py` 不超过 1500 行）：

```python
def search_sessions(
    *,
    workspace: Path,
    index: SessionIndex,
    user_id: str | None,
    template_id_prefix: str | None,
    q: str,
    limit: int,
    offset: int,
) -> SessionSearchResult:  # items, total, content_match_truncated
    ...
```

在 `Engine` 里新增 `search_sessions(...)` 薄包装。`routes/sessions.py` 的 `list_sessions` 接 `q: str | None = None`：q 不为空走 `search_sessions`，否则走原有 `list_sessions`。

## API 端点

### 修改：`GET /api/sessions`

新增可选 query 参数：`q: str | None`，长度上限 200 字符（超出截断）。

**返回**：原结构（`items / total / limit / offset`），加上：

- `content_match_truncated: bool`（仅 `q` 非空时出现，告诉前端"内容扫描可能漏了一些会话"，UI 可选显示提示）。

### 新增：`PATCH /api/sessions/{session_id}/pin`

**请求体**：

```json
{ "pinned": true }
```

**响应**：返回更新后的 SessionInfo（与 PATCH `/api/sessions/{id}` 一致）。

**鉴权**：与 `update_session` 一致，仅 owner 可改。

### 已存在：`DELETE /api/sessions/{session_id}`

复用，无改动。

## 前端改造

### Schema (`web/packages/core/src/schemas/session.ts`)

`SessionInfo` arktype 加：

```typescript
"is_pinned?": "boolean",
"pinned_at?": "string | null",
```

### API client (`web/packages/core/src/api/sessions.ts`)

- `fetchSessionsPage` 加 `q?: string`；URLSearchParams 中按需附加。
- `PaginatedSessionsResult` 加 `content_match_truncated?: boolean`。
- 新增 `pinSession(sessionId: string, pinned: boolean): Promise<SessionInfo>`，调用 `PATCH /api/sessions/{id}/pin`。

### Store (`web/packages/core/src/stores/session-store.ts`)

- 新增 action `pinSession(sessionId: string, pinned: boolean): Promise<void>`：调 API → patchSession 本地 → invalidateHomeSidebarSessions。
- `deleteSession` 已有，无改动。

### HomeSidebar (`web/apps/web/src/components/home/HomeSidebar.tsx`)

四处改动：

1. **搜索接入后端**：将 `searchQuery` 用 `useDeferredValue` 或简单的 `useEffect + setTimeout` debounce 后纳入 `useInfiniteQuery` 的 `queryKey`，并把 `q` 传进 `listSessionsPaginated`。废弃当前的 `query` 本地 filter，改为直接用 server 返回结果。
2. **置顶分组**：在分组前先把 `is_pinned` 的会话抽出来作为独立的"置顶"分组（`SESSION_GROUPS` 数组前插）。
3. **行内 hover 操作**：在 SessionListItem 内部加两个图标按钮——置顶（Pin/PinOff，lucide-react）与删除（Trash2）。两个按钮默认 `opacity-0`，行 `group-hover:opacity-100` 显现；同时给键盘聚焦增加 `focus-visible:opacity-100` 兜底。
4. **删除确认弹窗**：用现有 `Popover`（基于 radix）作为锚点弹窗承载确认 UI，避免引入新依赖。Popover 内含标题、说明文字、"取消/删除"两个按钮。点击"删除"调 store.deleteSession，乐观失败时通过 toast/inline error 提示（沿用 SessionDropdown 的 alert(error.message) 简版）。

注意：CLAUDE.md 明确禁止滥用 `useEffect`/`useRef`，搜索 debounce 优先用 `use-debounce` 包或 `React 19` 的 `useDeferredValue`。库已存在（`pnpm-lock.yaml` 检查）则直接复用，不存在则用 React 19 自带 `useDeferredValue`，无需新装包。

### 提取：`SessionListItem.tsx`

HomeSidebar 已经超过 300 行，且会话项 JSX 还要变得更复杂。把会话项渲染抽到 `web/apps/web/src/components/home/HomeSessionItem.tsx`（专属组件，不动 `components/session/SessionListItem.tsx`，那是另一个用法）。组件签名：

```typescript
interface HomeSessionItemProps {
  session: SessionInfo
  isActive: boolean
  isEditing: boolean
  titleDraft: string
  titleSaving: boolean
  onNavigate: () => void
  onBeginEdit: () => void
  onDraftChange: (text: string) => void
  onSaveTitle: () => void
  onCancelEdit: () => void
  onTogglePin: () => void
  onConfirmDelete: () => Promise<void>
}
```

## 测试策略

### 后端

- `tests/test_session_index_pin.py`（新文件）：
  - 创建 session → set_pinned(True) → list 顺序中该 session 排在最前
  - 多个置顶 session 按 `pinned_at DESC` 排
  - set_pinned(False) → 回落到时间排序
  - 旧 DB（无 is_pinned 列）打开后能 `_ensure_column` 自动迁移
- `tests/test_session_search.py`（新文件）：
  - intent LIKE 命中
  - 仅消息内容命中
  - 空 q / 纯空白 → 等同无 q
  - 大小写不敏感
  - 候选超过 cap → `content_match_truncated=True`
- `tests/test_server_session_routes.py` 或类似已有文件 +：
  - `GET /api/sessions?q=xxx` 集成测试
  - `PATCH /api/sessions/{id}/pin` happy path + 403 (非 owner)

### 前端

- HomeSidebar 已有测试？快速 grep 看；如无则只手测：
  - 输入关键词 → URL 上的 q 参数变化（DevTools Network 面板验证）
  - hover 出现按钮 → 点击置顶 → 列表立即重排
  - 点击删除 → 弹窗 → 确认 → 列表移除
  - 删除当前正在查看的对话 → 自动跳转

### 自检

```bash
uv run ruff check core/src/ host/src tui/src/ server/src/ tests/
uv run pytest tests/test_session_index_pin.py tests/test_session_search.py
cd web && pnpm typecheck && pnpm lint
```

## 安全考虑

- `q` 长度上限 200 字符避免恶意大正则。SQL 用参数化 `LIKE` + 转义 `%/_/\` 避免通配符注入（沿用既有 `_escape_like_prefix`）。
- 内容扫描在用户范围内：仅扫描 `user_id == current_user` 的会话，避免越权读他人会话内容。
- `PATCH /pin` 必须经 `_get_owned_session` 校验。
- 不返回 viewer 角色用户的 user_id，沿用既有规则。

## 不在本期范围

- 全文索引（FTS5）：当前数据规模不需要。后续若性能不够再迁。
- 多设备实时同步置顶/删除事件（Socket.IO 广播）：非首要。Socket.IO 已有 `session:updated` 通用事件可后续接入。
- 拖拽改置顶顺序：本期不做，置顶组按 `pinned_at` 自然排序。
