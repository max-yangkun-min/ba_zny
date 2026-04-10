# 实施计划

- [x] 1. 实现 Brave Search 工具（后端）
  - **文件**: `host/src/blade_agent/host/tool_host/search.py`（新建）, `host/src/blade_agent/host/tool_host/__init__.py`, `host/src/blade_agent/host/engine.py`
  - **做什么**: 新建 `SearchToolProvider`，包含 `WebSearch` 和 `WebFetch` 两个工具。使用 httpx 调用 Brave Web Search API（`/res/v1/web/search`），认证头 `X-Subscription-Token`。`WebFetch` 通过 `summary=1` 参数获取 AI 摘要。在 `Engine._register_builtin_providers()` 中检查 `BRAVE_SEARCH_API_KEY` 环境变量，有值时注册。`count` 参数上限 20，自动截断
  - **完成标准**: `BRAVE_SEARCH_API_KEY` 设置时 `engine._tool_registry.list_tools()` 包含 WebSearch 和 WebFetch；未设置时不包含。mock httpx 的单元测试通过
  - **测试**: 写单元测试覆盖正常搜索、API 错误、无 API key 不注册三种场景
  - **关联决策**: D-01, D-02

- [x] 2. 实现 Session 分享功能（后端）
  - **文件**: `host/src/blade_agent/host/sessions/index.py`, `server/src/blade_agent/server/routes/sessions.py`, `server/src/blade_agent/server/socketio_handlers.py`
  - **做什么**: 
    - SessionIndex: 新增 `shared` 列（`INTEGER NOT NULL DEFAULT 0`），通过 `_ensure_column` 迁移。更新 `_SELECT_COLUMNS`、`_row_to_info()`。新增 `update_shared()` 方法。`SessionInfo` 加 `shared: bool = False` 字段
    - sessions.py: 新增 `PATCH /api/sessions/{session_id}/sharing` 端点。新增 `_get_readable_session()` 函数。`GET /{id}`、`GET /{id}/messages`、`GET /{id}/tasks` 改用 `_get_readable_session`。`_session_to_dict` 接收 `user_id` 参数，返回 `shared` 和 `viewer_role` 字段
    - socketio_handlers.py: `_require_session_owner` 改为 `_require_session_access`，分享 session 允许订阅。`chat:send` 保持 owner-only
  - **完成标准**: 
    - owner 可以开启/关闭分享
    - 非 owner 登录用户可以读取已分享 session 的详情、消息、任务
    - 非 owner 访问未分享 session 返回 403
    - 非 owner 不能发送消息、回退、删除等写操作
  - **测试**: 写测试覆盖 owner/viewer/stranger 三种角色对各端点的访问
  - **关联决策**: D-03

- [x] 3. 实现 Session 分享功能（前端）
  - **文件**: `web/packages/core/src/schemas/session.ts`, `web/packages/core/src/api/sessions.ts`, `web/packages/core/src/stores/session-store.ts`, 前端 chat 页面相关组件
  - **做什么**:
    - schema: `SessionInfo` 增加 `shared?: boolean` 和 `viewer_role?: "owner" | "viewer"` 字段
    - API: 新增 `updateSharing()` 函数
    - store: 新增 `toggleSharing()` 方法
    - UI: session 详情添加分享开关（仅 owner）；分享时显示可复制 URL；viewer 模式下隐藏输入框、AskUser 回答区域、计划确认按钮、rewind/checkout 操作；非 owner 打开 `/chat/{id}` 时先调 GET API 判断可读性
  - **完成标准**: 前端分享开关可用，viewer 打开分享链接能看到历史消息但无法操作
  - **测试**: 不强求（UI 胶水代码，由端到端验证）
  - **关联决策**: D-03

- [x] 4. 增强 Grep 工具（ripgrep + 隐藏文件过滤 + 搜索路径显示）
  - **文件**: `host/src/blade_agent/host/sandbox/sandbox.py`, `host/src/blade_agent/host/tool_host/file_ops.py`
  - **做什么**:
    - sandbox.py: 新增 `_grep_ripgrep()` 异步方法（subprocess 调用 `rg --json --fixed-strings --glob '!.*' pattern path`）；将当前实现重命名为 `_grep_python()`；`grep()` 方法根据 `shutil.which("rg")` 自动选择。新增 `include_hidden` 参数，隐藏路径（`.` 开头）自动启用
    - file_ops.py: Grep 结果输出前加一行 `搜索路径: {path}` 文本；ToolSpec description 更新说明默认忽略隐藏文件
  - **完成标准**: 有 rg 时用 ripgrep 搜索，无 rg 时 fallback 到 Python 实现；默认忽略隐藏文件；结果包含搜索路径信息
  - **测试**: 写测试验证隐藏文件过滤、搜索路径显示、ripgrep/Python 结果一致性
  - **关联决策**: D-04, D-05
