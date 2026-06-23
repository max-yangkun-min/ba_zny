# 实施计划

- [x] 1. 服务端在 `chat:end` 暴露单次运行标识
  - **文件**: `host/src/blade_agent/host/orchestrator/chat.py`、`server/src/blade_agent/server/socket_schemas/__init__.py`
  - **做什么**: 在 `_run_chat` 已生成的 `chat_run_id` 基础上，把 `chat_run_id` 写入 `chat:end` 的 `end_payload`；在 socket schema 中显式声明 `chat_run_id`，并确认 `result` 字段仍被类型化支持。
  - **完成标准**: headless 和普通聊天的 `chat:end` payload 都包含 `chat_run_id`；旧客户端忽略新增字段不受影响；相关 socket schema 测试通过。
  - _需求：需求 4、需求 6、需求 7_

- [x] 2. payload 列表摘要补充 `chat_run_id`
  - **文件**: `host/src/blade_agent/host/sessions/payload_log_store.py`、payload log 相关测试
  - **做什么**: 修改 `list_payloads()` 查询，返回每条 LLM payload 的 `chat_run_id`；调整 `_payload_summary()` 字段下标和返回结构；保持 `get_payload()` 详情结构不变。
  - **完成标准**: `GET /api/sessions/{session_id}/payloads` 每项包含 `chat_run_id`；详情接口中的 `chat_run_id` 与列表一致；同一 session 多次运行可按 `chat_run_id` 分组。
  - _需求：需求 5、需求 6_

- [x] 3. TypeScript SDK 增加 session-first headless 入口
  - **文件**: `web/packages/agent-kit/src/client/resources/headless.ts`
  - **做什么**: 抽出共享执行逻辑；新增 `runInSession(sessionId, prompt, options)`，复用现有 Socket.IO headless 链路，在指定 session 上运行；保留现有 `run()` 的返回值和异常行为。
  - **完成标准**: `runInSession()` 不创建新 session；发送的 `chat:send` 使用外部传入的 `session_id`、`headless=true`、`output_schema` 和 `model`；成功时返回业务结果；失败/超时时错误 detail 包含 `session_id`。
  - _需求：需求 1、需求 2、需求 4、需求 7_

- [x] 4. TypeScript SDK 增加返回 session 元数据的便捷入口
  - **文件**: `web/packages/agent-kit/src/client/resources/headless.ts`
  - **做什么**: 新增 `runWithSession(prompt, options)`，内部创建 session 并运行 headless；成功返回 `{ session_id, chat_run_id, result }`；失败时尽可能在 `HeadlessError.detail` 中保留已创建的 `session_id` 和已知的 `chat_run_id`。
  - **完成标准**: 便捷 API 成功返回 session 与运行标识；现有 `headless.run()` 仍只返回业务结果；错误路径不会丢失可排查的 session 信息。
  - _需求：需求 1、需求 3、需求 6、需求 7_

- [x] 5. 更新 Socket.IO TypeScript 类型与 SDK 测试
  - **文件**: `web/packages/agent-kit/src/client/types/socket-events.ts`、`web/packages/agent-kit/tests/blade-client.test.ts`
  - **做什么**: 让 `ChatEndPayload` 类型包含 `chat_run_id`；补充 SDK 单测覆盖 `runInSession()`、`runWithSession()`、现有 `run()` 兼容、失败事件、超时和并发 session 过滤。
  - **完成标准**: `cd web && pnpm typecheck` 通过；agent-kit 相关测试通过；生成类型若有脚本则通过脚本更新，不手改生成区的核心定义。
  - _需求：需求 2、需求 3、需求 4、需求 7_

- [x] 6. 补充服务端和 payload log 回归测试
  - **文件**: `host/tests/`、`server/tests/` 或现有对应测试文件
  - **做什么**: 增加 host/server 测试，覆盖 `chat:end.chat_run_id`、socket schema 字段、payload summary 的 `chat_run_id`；确认非 headless 普通聊天和历史查询行为不变。
  - **完成标准**: 新增测试通过；`uv run pytest` 至少覆盖相关测试文件；`uv run ruff check core/src/ host/src/ server/src/ tests/` 通过。
  - _需求：需求 4、需求 5、需求 6、需求 7_

- [x] 7. 更新 SDK 使用文档与示例
  - **文件**: `docs/specs/260622-headless-run-trace/design.md`、相关 SDK 文档或 README（按现有文档落点确认）
  - **做什么**: 增加三种用法说明：兼容旧 `headless.run()`、推荐的 `createSession + subscribe + runInSession()`、便捷的 `runWithSession()`；说明 `chat_run_id` 是技术运行标识，不是业务编号。
  - **完成标准**: 文档中有可复制的 TypeScript 示例；明确如何通过 `session_id/chat_run_id` 查询 `/messages` 和 `/payloads`；没有把 Socket.IO 误描述为裸 TCP。
  - _需求：需求 1、需求 3、需求 5、需求 6、需求 7_

- [x] 8. 端到端手动验证
  - **文件**: 不限定，必要时新增临时验证说明到本 spec
  - **做什么**: 启动后端和前端，使用 SDK 或小脚本创建 session、订阅实时事件、调用 `runInSession()`；运行结束后查询 messages 和 payloads，确认按 `chat_run_id` 能关联本次运行。
  - **完成标准**: 实时收到 `turn:start` / `turn:patch` / `turn:end` / `chat:end`；`chat:end` 含 `chat_run_id`；payload 列表可按同一 `chat_run_id` 筛出本次 LLM 请求；现有 `headless.run()` 冒烟仍通过。
  - _需求：全部_
