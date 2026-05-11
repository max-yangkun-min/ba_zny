# 实施计划

- [ ] 1. 后端：`SessionIndex` 加 `is_pinned` / `pinned_at`
  - `_ensure_schema()` 通过 `_ensure_column` 兜底新增两列
  - `SessionInfo` 数据类加 `is_pinned: bool = False`、`pinned_at: datetime | None = None`
  - `_SELECT_COLUMNS` / `_row_to_info` 同步
  - `list()` 排序改为 `is_pinned DESC, pinned_at DESC, created_at DESC`
  - 新增 `set_pinned(session_id, pinned)` 方法
  - _需求：1_

- [ ] 2. 后端：拆出 `_session_search.py` 实现两阶段搜索
  - 标题 LIKE 阶段（直接复用 `SessionIndex._build_filters` 加上 `intent LIKE` 条件）
  - 候选扫描阶段（按 `updated_at DESC` 取最多 200 条未命中候选，每条最多读 2 MB JSONL，命中 `kind in MESSAGE_BEARING_KINDS` 的消息文本）
  - 返回 `SessionSearchResult { items, total, content_match_truncated }`
  - _需求：2_

- [ ] 3. 后端：`Engine` 加 `set_pinned(...)` 与 `search_sessions(...)` 转发
  - `set_pinned`：经 SessionManager → SessionIndex；返回 SessionInfo
  - `search_sessions`：构造路径，转 `_session_search.search_sessions`
  - _需求：1, 2_

- [ ] 4. 后端：扩展 / 新增路由
  - `GET /api/sessions` 加 `q: str | None` query 参数；非空时走 `engine.search_sessions`，否则保留原路径
  - `count_sessions` 在有 `q` 时返回阶段一标题命中数 + 阶段二实际命中数
  - 新增 `PATCH /api/sessions/{session_id}/pin`，请求体 `{pinned: bool}`，复用 `_get_owned_session` 鉴权，返回 `_session_to_dict(updated_session, user_id)`
  - _需求：1, 2_

- [ ] 5. 后端：测试
  - `tests/test_session_index_pin.py`：新列迁移、set_pinned、list 排序
  - `tests/test_session_search.py`：标题命中、内容命中、空 q、cap 截断、case-insensitive
  - 在已有 `tests/test_server_e2e.py` 或新建 `tests/test_session_routes_pin_search.py` 中加 PATCH /pin 与 q 搜索的 happy path
  - _需求：1, 2, 3_

- [ ] 6. 前端：schema + API client
  - `web/packages/core/src/schemas/session.ts`：`SessionInfo` 加 `is_pinned?: boolean`、`pinned_at?: string | null`
  - `web/packages/core/src/api/sessions.ts`：`fetchSessionsPage` / `listSessionsPaginated` / `listSessions` 支持 `q`；`PaginatedSessionsResult` 加 `content_match_truncated?: boolean`
  - 新增 `pinSession(sessionId, pinned): Promise<SessionInfo>`
  - _需求：1, 2_

- [ ] 7. 前端：Zustand store
  - 新增 `pinSession(sessionId, pinned)` action：调 API，本地 patchSession，invalidateHomeSidebarSessions
  - `deleteSession` 已有，无变化
  - _需求：1, 3_

- [ ] 8. 前端：HomeSidebar 接入后端搜索
  - 用 `useDeferredValue` 把 `searchQuery` debounce 到 query
  - `useInfiniteQuery` 的 `queryKey` 包含 `deferredQuery`；`queryFn` 把 `q` 透传
  - 移除当前的本地 `intent.toLowerCase().includes(q)` 过滤
  - 空 q 时行为与现状一致
  - _需求：2_

- [ ] 9. 前端：抽出 `HomeSessionItem` 组件 + 增加置顶/删除按钮
  - 新文件 `web/apps/web/src/components/home/HomeSessionItem.tsx`
  - hover 显现 `Pin / PinOff / Trash2` 三按钮（编辑标题保留）
  - 点击置顶 → 调 `pinSession`，乐观切换图标，失败 alert
  - 点击删除 → 触发 Popover 内的确认 UI
  - _需求：1, 3, 4_

- [ ] 10. 前端：分组渲染加入"置顶"组
  - `groupedSessions` 计算时把 `is_pinned` 抽出来作为独立 group 放最前
  - 分组 label "置顶"
  - _需求：1_

- [ ] 11. 前端：删除确认 Popover
  - 复用 `web/apps/web/src/components/ui/popover.tsx`
  - PopoverContent 含标题"确定要删除这个对话吗？"+ 说明 + 取消/删除按钮
  - 删除按钮 disabled while pending；失败 alert 错误信息
  - _需求：3, 4_

- [ ] 12. 自检 + lint
  - `uv run ruff check ...`
  - `uv run pytest tests/test_session_index_pin.py tests/test_session_search.py tests/test_session_routes_pin_search.py`
  - `cd web && pnpm typecheck && pnpm lint`
  - 浏览器手测：搜索内容命中 + 置顶 + 删除三链路（启动 server + web）
  - _需求：1, 2, 3, 4_
