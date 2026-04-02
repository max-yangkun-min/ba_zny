# 审查结论（基于当前 diff）

## 已发现并修复的问题

1. **严重｜安全** — `session:subscribe` 读取 `PLAN.yaml` 未校验会话归属
- 文件: `server/src/blade_agent/server/socketio_handlers.py`
- 现象: 任何携带有效 JWT 的连接只要知道 `session_id` 就可触发订阅并读取他人会话计划快照。
- 处理: 新增 `_require_session_owner`（基于会话所属用户）并在 `session:subscribe` 以及 `chat:send` 中校验，未授权则返回 `system:error`。

2. **中等｜健壮性** — `PLAN.yaml` 恢复逻辑异常处理不完整
- 文件: `server/src/blade_agent/server/socketio_handlers.py`
- 现象: 仅捕获 `OSError`，无法覆盖读取内容异常（如编码失败/权限异常），可能导致订阅事件失败。
- 处理: 扩展为 `except Exception` 并记录 `exception` 详情，避免异常穿透。

3. **中等｜正确性** — `skill:stats:update` 前端未按会话隔离失效
- 文件: `web/packages/core/src/api/socket.ts`
- 现象: `skill:stats:update` 监听未使用 `session_id`，会在会话快速切换时对当前订阅会话误刷新。
- 处理: 监听器改为读取 `data.session_id` 并与 `subscribedSession` 校验一致后再 `invalidateSkillStats`。

## 未发现新增明显性能回归

- `skill-stats` 轮询间隔已从 5 秒下调到 30 秒。
- 仅在相关工具调用成功或进行中事件后触发一次事件刷新，未见新增高频 N+1 查询。
