# 实施计划

- [x] 1. 持久化与领域服务
  - `server/src/blade_agent/server/db_models.py` 新增 `SessionMessageQueueRow` / `QueuedChatMessageRow`
  - `server/alembic/versions/<rev>_session_message_queue.py` 新建迁移（`down_revision = "d9e0f1a2b3c4"`）
  - `server/src/blade_agent/server/session_message_queue.py`：`SessionMessageQueueStore` + `SessionMessageQueueService`（enqueue / update / reorder / cancel / deliver / pause / resume / dispatch / snapshot / consume_supplements / on_run_finished / recover_after_restart / delete_session_queue）
  - `server/src/blade_agent/server/deps.py` 构造服务，替换 `append_pending_user_message` / `drain_pending_user_messages` 的内存兜底
  - _需求：需求 1、2、3、6_

- [x] 2. 服务端调度与传输
  - `socketio_chat_handlers.py`：`chat:send` 支持 `sid=None`；登记活动运行标识；`_run().finally` 按终态调用 `on_run_finished`；运行启动注册给队列服务
  - `socketio_handlers.py`：`chat:queue:*` 命令薄委托；`chat:append` 去掉降级分支；`stop_session` 先暂停
  - `socketio_handlers.py` 新增 `chat:queue:update` / `reorder` / `deliver` / `resume`
  - `socket_schemas/__init__.py` 注册新事件与 ack 模型
  - `socket_session_route_proxy.py`：通用命令转发 + `_FORWARDED_EVENTS` 加入 `chat:queue:updated`
  - `app.py` lifespan 接入重启恢复；`routes/sessions.py` 删除会话时清理队列
  - `routes/_agent_board_notify.py` 保持内部通知补充语义
  - _需求：需求 1、4、5、7_

- [x] 3. SDK（`@blade-hq/agent-client` / `@blade-hq/agent-react`）
  - `src/session/queue.ts` 共享判定与操作
  - `agent-session.ts` 队列状态切片、操作、`chat:queue:updated` 处理；删除 `append()` 的乐观气泡
  - `src/types/socket-events.ts` 由 `gen:types` 重新生成
  - `SessionQueuePanel.tsx` 共享队列面板；`ChatInput` 删除 `sendMode`；`ChatSurface`/`AgentChat` 接线
  - `chat:append` 的 ack 类型已登记进 `ACK_EVENTS` 并重新生成 `socket-events.ts`
  - _需求：需求 7、8_

- [x] 4. 内置 Web
  - `stores/chat-store.ts` 队列切片（复用共享判定）
  - `sockets/event-bridge.ts` 队列命令与 `chat:queue:updated`；`append()` 不再写入乐观用户消息
  - `ChatInput.tsx` 删除模式开关并接队列面板；`ChatView.tsx` 渲染面板
  - 浏览器扩展经 `#blade-agent-ui` 复用同一棵树，不新增 `@/` 依赖
  - _需求：需求 8、7_

- [x] 5. 验证与证据
  - `tests/test_session_message_queue.py`：状态机、幂等、并发冲突、领取唯一、补充消费与退回、停止暂停、重启恢复
  - `tests/test_server_socketio_handlers.py` / `tests/test_socketio_session_route_proxy.py`：旧断言按新契约更新
  - 前端：`pnpm -F @blade-hq/agent-client gen:types:check`、两个 SDK 与 `apps/web` 的 typecheck/build/test
  - 本地可跑的验收：入队 → 逐条接续 → 编辑/重排/删除 → 立即补充 → 停止暂停 → 继续执行，
    由 `tests/test_session_message_queue.py`（含真实 agent loop 用例）与
    `tests/test_server_socketio_handlers.py::test_queued_messages_run_one_after_another_when_the_turn_completes` 覆盖
  - 前端：`pnpm -r typecheck`、`pnpm api:check`、`gen:types:check`、两侧 build 与 vitest 全绿
  - **未覆盖**：真实沙盒 + 浏览器的端到端（关闭浏览器继续执行、暂停后重开、双页面乱序）
    与跨实例 owner 路由的真机验证，需要一台能起服务、沙盒与模型的环境
  - _需求：全部_
