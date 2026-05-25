# 定时任务实现反思

## 结论

本次实现与 `requirements.md` / `design.md` 的关键决策一致，未发现需要修复的真实代码问题。
代码、路由、调度器与 Web 页面没有出现必须处理的重复逻辑、过度抽象或范围蔓延。

## 代码质量

- `ScheduledTaskStore` 以 dataclass + SQLite 自建 schema 实现，写法与现有 store 风格一致；CRUD、
  run 状态流转、cron/timezone 校验集中在同一边界内，未发现需要拆分的重复代码。
- `SchedulerService` 的职责清晰：tick、抢占、串行检查、创建会话、收敛后台运行。当前抽象足够小，
  不需要再引入任务执行器或调度框架。
- `ScheduledTasksPage.tsx` 行数较长但仍在可接受范围内，本期没有跨页面复用压力；为体积拆组件属于
  风格性重构，不符合“默认不修”原则。

## 架构合理性

- REST 路由使用 `Depends(deps.get_current_user_id)`，自然复用 cookie 与 `sk-blade-*` token 鉴权，
  与 `api_keys` / 现有 route 风格一致。
- Store 放在 server 层并使用 `.sessions.db`，与现有 `ApiKeyStore`、`UserDB`、其他 server 邻接设施一致。
- 调度器由 server lifespan 启停，符合设计中的单进程假设；关停路径会取消 active run 并落
  `interrupted`，没有发现后台任务泄漏。
- `skip_confirmations` 通过 per-run `tool_approval_override` 接入，没有新造审批机制。

## Scope Reduction

- D-01：已落地。后端只认 cron + timezone，Web 负责 Daily / Weekly / Monthly 友好选择器转换。
- D-02：已落地。每分钟 tick + `croniter`，`next_run_at` 持久化，错过不补跑。
- D-03：已落地。调度器由 server lifespan 启动 / 停止。
- D-04：已落地。每次触发都 `create_session` 新建独立会话。
- D-05：已落地。以数据库 running run 为主判据，同一任务未结束时写 `skipped`。
- D-06：已落地。外部接口与 Web 共用 `/api/scheduled-tasks`，统一鉴权依赖。
- D-07：已落地。`start` / `stop` 是 `enabled` 的便捷接口，PATCH 也能修改 `enabled`。
- D-08：已落地。跳过确认映射到 `AutoApproveToolApproval`。
- D-09：已落地且已收敛。本期高级设置只保留 `model`，未引入 connectors/cloud computer/mode 等额外概念。
- D-10：已落地。数据写入现有 `.sessions.db` 的 `scheduled_tasks` 与 `scheduled_task_runs`。

## 验证

- `uv run ruff check core/src/ host/src/ server/src/`：通过。
- `uv run pytest tests/test_scheduled_task_store.py tests/test_scheduler_service.py tests/test_scheduled_tasks_route.py`：
  17 passed。
- `cd web && pnpm typecheck`：通过。
- `cd web && pnpm lint`：通过但有 1 个 diff 外既有 warning：
  `apps/web/src/components/layout/GlobalHeader.tsx` 的 `activeSessionId` exhaustive-deps 提示。按限制未修改。

## 修复摘要

本轮反思未发现真实缺陷，因此没有代码修复提交。
