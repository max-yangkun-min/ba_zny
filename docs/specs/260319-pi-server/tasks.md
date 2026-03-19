# 实施计划

## 第一阶段：基础设施

- [ ] 1. 安装依赖 + 目录结构
  - 在 pi-prototype/package.json 中添加 hono, @hono/node-server, socket.io, jsonwebtoken, bcryptjs, better-sqlite3, mime-types 及对应 @types
  - 创建 src/server/ 目录结构：app.ts, auth.ts, bridge.ts, message-converter.ts, session-manager.ts, routes/auth.ts, routes/sessions.ts, routes/skills.ts
  - 创建 src/server.ts 入口
  - _需求：5_

- [ ] 2. 认证模块 (server/auth.ts)
  - SQLite users 表初始化
  - register: bcrypt hash + UUID 生成 + JWT 签发
  - login: bcrypt compare + JWT 签发
  - verifyToken: JWT 验证中间件
  - _需求：4_

- [ ] 3. REST 路由 — 认证 (routes/auth.ts)
  - POST /api/auth/register
  - POST /api/auth/login
  - GET /api/auth/me (带 JWT 中间件)
  - _需求：1, 4_

## 第二阶段：会话管理

- [ ] 4. AgentManager 改动
  - AgentManagerOptions 新增 sessionId?: string
  - 构造函数中 sessionId 优先使用传入值
  - _需求：3_

- [ ] 5. 会话管理器 (server/session-manager.ts)
  - SQLite sessions 表初始化
  - createSession / getSession / listSessions / deleteSession
  - validateOwnership
  - ensureAgentManager（懒初始化 AgentManager + 注入 extensions + 设置 bridge）
  - runPrompt（并发保护 + try/finally 状态管理）
  - isRunning / setInputCallback / resolveInput
  - _需求：3_

- [ ] 6. REST 路由 — 会话 (routes/sessions.ts)
  - GET /api/sessions
  - POST /api/sessions
  - GET /api/sessions/{id}
  - DELETE /api/sessions/{id}
  - GET /api/sessions/{id}/messages
  - GET /api/sessions/{id}/tasks (返回 [])
  - GET /api/sessions/{id}/checkpoints (返回 [])
  - POST /api/sessions/{id}/rewind (返回 501)
  - GET /api/sessions/{id}/background-tasks
  - GET /api/sessions/{id}/background-tasks/{task_id}
  - POST /api/sessions/{id}/background-tasks/{task_id}/stop
  - GET /api/sessions/{id}/files/* (带路径遍历防护)
  - _需求：1, 3, 7_

## 第三阶段：事件桥接

- [ ] 7. PlanMode 改动
  - CreatePlanModeExtensionOptions 新增 onPhaseChange 回调
  - 在 before_agent_start, setExecutingPhase, session_start 中调用
  - _需求：2_

- [ ] 8. AskUserQuestion 改动
  - createAskUserQuestionExtension 接受 inputHandler 参数
  - Server 模式下通过 inputHandler 转发问题到前端
  - CLI 模式不受影响（不传 inputHandler 时走原有逻辑）
  - _需求：2_

- [ ] 9. 事件桥 (server/bridge.ts)
  - setupBridge: session.subscribe() 监听 pi-mono AgentSessionEvent
  - 映射: text_delta → llm:content:delta, thinking_delta → llm:thinking:delta
  - 映射: toolcall_end → llm:tool_call:created, done → llm:response:done
  - 映射: tool_execution_end → tool:result:done
  - 映射: turn_start → loop:turn
  - bridgeActivityEvent: agent:start → skill:start, agent:end → skill:end
  - _需求：2, 6_

- [ ] 10. 消息格式转换 (server/message-converter.ts)
  - convertMessages: AgentMessage[] → ChatMessage[]
  - extractPlanMarkers: session entries → PlanMarker[]
  - stableEntryId 确定性 ID 生成
  - 处理 user/assistant/toolResult 三种消息类型
  - 插入 planning markers
  - _需求：3_

## 第四阶段：Socket.IO + 整合

- [ ] 11. Hono App + Socket.IO 初始化 (server/app.ts)
  - createApp 工厂函数
  - Socket.IO 连接认证（JWT）
  - session:subscribe / session:unsubscribe
  - chat:send（含 askUserQuestion 回复检测 + 并发保护）
  - chat:stop
  - _需求：2_

- [ ] 12. Server 入口 (server.ts)
  - 命令行参数解析 (workspace, port)
  - 创建 HTTP server + Hono + Socket.IO
  - 启动监听
  - _需求：5_

- [ ] 13. REST 路由 — 技能 (routes/skills.ts)
  - GET /api/skills（代理 Skill Registry）
  - GET /api/skills/{name}
  - _需求：1_

## 第五阶段：测试

- [ ] 14. 单元测试 — message-converter
  - 测试 user/assistant/toolResult 消息转换
  - 测试 planning markers 插入
  - 测试 stableEntryId 确定性
  - _需求：3_

- [ ] 15. 集成测试 — REST API
  - 认证流程端到端
  - 会话 CRUD 端到端
  - 文件服务路径安全
  - _需求：1, 4, 7_

- [ ] 16. 集成测试 — Socket.IO 事件流
  - 录制机制 + 事件序列断言
  - Payload 结构断言
  - 流式/历史一致性断言
  - 异常路径（chat:stop, 并发, 跨用户）
  - _需求：2, 3_

- [ ] 17. Build + Lint 验证
  - pnpm build 通过
  - biome/eslint lint 通过
  - TypeScript 编译无错误
  - _需求：5_
