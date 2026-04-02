# 实施计划

- [x] 1. 后端：tool 执行后条件 emit `workspace:changed` 事件
  - 在 `agent_loop.py` 的 `tool:result:done` emit 之后，检查工具名是否在 `{"Write", "Edit", "run_skill_tool"}` 中，是则 emit `workspace:changed`
  - _需求：需求 1b_

- [x] 2. 后端：subscribe 时推送最新 PLAN.yaml
  - 在 `socketio_handlers.py` 的 `subscribe` handler 中，`enter_room` 之后用 `asyncio.to_thread` 读取 PLAN.yaml 并推送 `plan:status:update` 事件
  - 异常隔离，读取失败只 log 不中断 subscribe
  - _需求：需求 2_

- [x] 3. 前端：`_patchPlanWriteArguments` 增加失败 Write 跳过逻辑
  - 在 `socket.ts` 中 `tc.name !== "Write"` 检查之后，增加 `tc.status && tc.status !== "done"` 和 `result.startsWith("错误")` 的跳过
  - _需求：需求 3_

- [x] 4. 前端：监听 `workspace:changed` 事件 invalidate file-tree + 降低轮询频率
  - 在 `socket.ts` 中新增 `workspace:changed` 事件监听，收到后 invalidate `["file-tree", sessionId]` query
  - 在 `use-skill-stats.ts` 中将 `refetchInterval` 从 5000 改为 300_000（5 分钟）
  - 在 `FileTree.tsx` 中将 streaming 时的轮询从 5s 改为 60s
  - _需求：需求 1a, 1b_

- [x] 5. 前端：plan:status:update pending 暂存机制
  - `plan:status:update` handler 始终存入 `_pendingPlanYaml`，同时如果 messages 已存在也立即 patch
  - 新增 `applyPendingPlanYaml()` 方法，在 `session-store.ts` 消息加载后调用
  - _需求：需求 2_
