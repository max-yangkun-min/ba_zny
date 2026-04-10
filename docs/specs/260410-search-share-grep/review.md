# Codex 审查结论

## 严重问题（已在 design.md 中修复）

1. **WebFetch 的 Brave Summarizer 调用方式错误**：Summarizer API 需要两步流程（先 search 拿 key，再用 key 获取摘要），且已被标记为 deprecated。改为使用 `web/search` + `summary=1` 参数实现。
2. **Session 分享 Socket.IO 权限边界有漏洞**：广播不止 turn 事件，还包括 artifact、bg task 等。需定义共享的最小数据面。
3. **前端路由不匹配**：当前是 `/chat/:sessionId` 而非 `/session/{id}`。
4. **前端 schema 不足**：仅 `shared` 字段无法区分 owner 和 viewer，需返回 `viewer_role`。
5. **python-ripgrep 包名/API 不确定**：改用 subprocess 调用 rg 或确认具体包。
6. **Grep 输出格式变更是 breaking change**。

## 中风险问题

- 数据库迁移需同步更新 `_SELECT_COLUMNS`、`_row_to_info()`、`create()` 等
- Grep 隐藏文件的触发规则不清晰
- Brave count 参数缺少边界校验

## 2026-04-10 补充审查（本轮已修复）

### 严重问题

1. **共享 viewer 的 Socket.IO 订阅仍会进入 owner 房间，导致越权接收 artifact、后台任务、错误详情等非历史数据面事件**  
   已修复：拆分 `shared` viewer 专用 room，并在 `SocketBridge` 中为 viewer 使用独立的 projection builder，只转发与历史加载一致的只读事件（turn/chat/session:rewind）。

2. **owner 取消分享后，已订阅的 viewer 仍会继续接收后续实时事件**  
   已修复：viewer 事件发射改为按当前 `session.shared` 实时判定；`session:unsubscribe` 同时退出 owner/viewer 两类房间，避免残留订阅。

3. **共享会话详情接口会向 viewer 暴露 owner 的 `user_id`**  
   已修复：`_session_to_dict()` 对 viewer 统一隐藏 `user_id`，仅 owner 可见。

### 验证

- `uv run pytest tests/ --ignore=tests/test_server_memories.py`
- 结果：`555 passed, 9 skipped`
