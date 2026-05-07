# 实施计划

- [x] 1. 建立演示状态与 API
  - **文件**: `host/src/blade_agent/host/sessions/index.py`, `host/src/blade_agent/host/sessions/manager.py`, `server/src/blade_agent/server/routes/sessions.py`, `web/packages/core/src/api/sessions.ts`, `web/packages/core/src/schemas/session.ts`
  - **做什么**: 为 session 增加 `replay_state`，实现启动回放会话、更新速度、转入自主模式的 REST API 和前端类型。
  - **完成标准**: 旧数据库 migration 通过；普通 session API 返回兼容；能从历史会话创建回放会话。
  - **关联决策**: D-01, D-02, D-06, D-07

- [x] 2. 实现回放素材抽取与输入一致性判定
  - **文件**: `host/src/blade_agent/host/orchestrator/replay.py`, `tests/test_replay_mode.py`
  - **做什么**: 从 `JsonlHistoryStore` 抽取下一段回放素材，拒绝包含子 Agent 的会话，实现第一版字面相似度判定。
  - **完成标准**: 能识别下一条历史用户输入、后续 assistant/tool entries 和素材结束；测试覆盖一致、不一致、子 Agent 拒绝。
  - **关联决策**: D-01, D-05, D-07

- [x] 3. 接入 Socket.IO 演示运行流程
  - **文件**: `server/src/blade_agent/server/socketio_handlers.py`, `host/src/blade_agent/host/orchestrator/replay.py`, `server/src/blade_agent/server/bridge.py`
  - **做什么**: 在 `chat:send` 中拦截回放会话，处理继续演示、保持回放模式、转入自主模式和素材结束；复用普通 turn 投影事件。
  - **完成标准**: 输入一致时不调用实时 LLM；输入不一致时发 `replay:input_mismatch`；选择继续后进入普通 `engine.chat()`；REST 历史加载与实时结果一致。
  - **关联决策**: D-04, D-05, D-06, D-08

- [x] 4. 完成前端入口与运行时交互
  - **文件**: `web/apps/web/src/components/layout/HeaderActions.tsx`, `web/apps/web/src/components/session/SessionDetail.tsx`, `web/apps/web/src/components/layout/CenterPanel.tsx`, `web/packages/core/src/api/socket.ts`, `web/packages/core/src/stores/session-store.ts`
  - **做什么**: 增加设置页入口、历史会话入口、速度选择、状态角标、右键速度菜单、不一致决策弹窗。
  - **完成标准**: 能创建回放会话并跳转；回放模式浅蓝角标、自主模式灰色角标；mismatch 弹窗决策能继续或保持演示。
  - **关联决策**: D-03, D-05, D-06

- [x] 5. 验证、文档对齐与发布准备
  - **文件**: `docs/specs/260506-replay-mode/*`, `tests/*`, `web/packages/core/src/**/*.test.ts`
  - **做什么**: 补齐自动化测试、前端类型检查和 lint，更新规格文档与最终实现一致。
  - **完成标准**: `uv run pytest` 相关测试通过；`cd web && pnpm typecheck && pnpm lint` 通过；PR 描述使用中文并关联 issue。
  - **关联决策**: D-01, D-02, D-03, D-04, D-05, D-06, D-07, D-08
