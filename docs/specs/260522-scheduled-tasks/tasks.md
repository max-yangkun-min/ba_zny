# 实施计划 — 定时任务（Scheduled Tasks）

- [x] 1. 持久化层：ScheduledTaskStore
  - **文件**：新增 `server/src/blade_agent/server/scheduled_tasks.py`（必要时拆 `scheduled_task_models.py`）
  - **做什么**：实现 `ScheduledTask` / `ScheduledTaskRun` 数据类、`ScheduledTaskStore`
    （`scheduled_tasks` + `scheduled_task_runs` 两表的自建 schema 与 CRUD），含 cron 合法性校验、
    用户隔离、原子抢占用的 `claim_due()` 方法、run 状态流转、启动恢复用的「遗留 running 清理」方法。
    参照 `api_keys.py` 的连接管理与代码风格。
  - **完成标准**：`uv run pytest` 下新增的 store 单测全过（CRUD / 用户隔离 / cron 校验 /
    原子抢占 / next_run 计算 / 过期跳过）；`server/pyproject.toml` 加入 `croniter` 依赖；
    `uv run ruff check server/src/` 通过。
  - **关联决策**：D-01, D-02, D-05, D-10

- [x] 2. 调度器 + 无人值守运行
  - **文件**：新增 `server/src/blade_agent/server/scheduler.py`；改 `server/.../app.py`（lifespan）、
    `server/.../deps.py`；按 design 第 4 节改 chat 链路（`ChatRequest` / `_chat_service.py` /
    `engine.py` 的 `_chat` / `orchestrator/chat.py` 的 `_run_chat`）新增 `tool_approval_override`，
    新增 `AutoApproveToolApproval`。
  - **做什么**：`SchedulerService` 每分钟 tick、原子抢占到点任务、新建会话 + 后台 `engine.chat`
    无人值守运行、run 状态流转、启动恢复遗留 running；lifespan 启停调度器；deps 暴露 store/scheduler。
  - **完成标准**：调度器单测过（串行防并发写 skipped、触发调用 create_session+chat、状态流转、
    启动恢复）；server 能正常启动（`uv run uvicorn ...` 无报错）；lint 通过；
    单文件均 ≤1500 行。
  - **关联决策**：D-02, D-03, D-04, D-05, D-08

- [x] 3. 外部 REST API
  - **文件**：新增 `server/src/blade_agent/server/routes/scheduled_tasks.py`；改 `app.py` 注册 router
  - **做什么**：实现 `/api/scheduled-tasks` 的 CRUD + `/start` + `/stop` + `/{id}/runs` +
    `/calendar`，token / cookie 双鉴权（复用 `deps.get_current_user_id`），全量 `user_id` 过滤，
    cron 非法 422、不存在 404、calendar 区间上限。Pydantic 模型仿 `routes/api_keys.py`。
  - **完成标准**：REST 集成测试过（token 鉴权、跨用户 404、cron 非法 422、start/stop 改 enabled、
    calendar 区间上限）；lint 通过。
  - **关联决策**：D-06, D-07

- [x] 4. Web 数据层 + Calendar/Tasks 视图
  - **文件**：`web/packages/core` 新增 scheduled-tasks API client + arktype schema；
    `web/apps/web/src` 新增 `/scheduled` 页面（Calendar + Tasks 两 Tab）及相关组件；`App.tsx` 注册路由
  - **做什么**：TanStack Query 封装列表/详情/日历/runs 与增删改 mutation；Calendar 月网格视图
    （上一月/下一月/今天，标注触发日）；Tasks 列表视图（标题、周期友好描述、启用开关、下次触发时间）。
  - **完成标准**：`cd web && pnpm typecheck && pnpm lint` 通过；`/scheduled` 页面能加载并在
    两个视图间切换、展示数据；遵守 CLAUDE.md 的 useEffect/Zustand selector 约束。
  - **关联决策**：D-01

- [x] 5. Web 新建/编辑弹窗 + 启停/删除/运行记录
  - **文件**：`web/apps/web/src` 新增 New/Edit scheduled task 弹窗组件及运行记录展示组件
  - **做什么**：新建/编辑弹窗（标题、Daily/Weekly/Monthly + 日 + 时间的周期选择器并编译为 cron、
    可选过期日期、prompt、Skip confirmations 开关、Advanced settings 折叠区含 model）；
    任务行支持编辑/删除/启停；可展开查看运行记录并跳转到对应会话。视觉对齐 Manus 截图。
  - **完成标准**：`cd web && pnpm typecheck && pnpm lint` 通过；端到端可创建/编辑/启停/删除
    定时任务，cron 由友好选择器正确编译，编辑回显正确。
  - **关联决策**：D-01, D-09
