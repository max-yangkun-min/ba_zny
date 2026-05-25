# 设计审查记录（Codex）

Codex 以独立工程师身份审查 `design.md`，核对了 `engine.create_session` / `engine.chat` /
`ToolApproval` / SQLite 连接管理等真实源码。结论与处理如下。

## 可行点（确认保留）

- 「每分钟 asyncio tick + croniter」方案匹配需求（分钟精度、错过不补跑、轻量单进程），
  无需 APScheduler/Celery。
- lifespan 集成参照 `run_flush_loop` 正确。
- `engine.chat(event_handler=None)` 无 WebSocket 路径可行，历史写入不依赖 WebSocket。
- `ScheduledTaskStore` 自建 schema、独立 sqlite 连接（WAL + busy_timeout）与
  `ApiKeyStore` / `UserDB` / `QuickScenarioStore` 模式一致，无冲突。

## 问题点 → 已修正

1. **`create_session` 没有 `mode` 参数** —— 已核对真实签名，从数据模型删除 `mode` 字段，
   高级设置本期只保留 `model`（design 第 2、4、6 节已改）。
2. **`engine.chat` 真实签名** —— 已写入 design 第 4 节；`model_override` 可用。
3. **chat 并发约束** —— engine 按 `session_id` 串行；同一 scheduled task 的串行必须由调度器
   用数据库 run 状态保证，已在 design 第 3、4 节明确「数据库为主判据」。
4. **skip_confirmations 不能写「实现阶段确定」** —— 已给出 committed 改造路径：
   `ChatRequest` / `ChatService` / `_chat` 增加 `tool_approval_override`，
   `ChatOrchestrator._run_chat` 用 `request.tool_approval_override or self._tool_approval`，
   新增 `AutoApproveToolApproval`。design 第 4 节已写明。
5. **原子抢占** —— 到点判定改为单条 `UPDATE ... WHERE next_run_at<=now` + `rowcount` 抢占，
   避免 tick 重叠 / 重启边界重复触发。design 第 3 节已改。
6. **启动恢复** —— 调度器启动时把遗留 `running` run 标为 `interrupted`，否则永久阻塞同 task。
   design 第 3 节已加。
7. **单进程假设** —— 已在 design 第 3 节显式声明；多实例需另加 `locked_until`/`owner` lease，
   本期不做。
8. **calendar 端点防滥用** —— 已加区间上限 92 天 + occurrences 上限，超限 422。

## 遗留取舍（记录，不阻塞）

- 无人值守运行中若默认审批策略产生 `ASK_USER`：本期按引擎默认行为处理，不为定时任务额外造
  交互通道。建议用户对需要审批的定时任务直接开 `skip_confirmations`。

## 实现后硬审查

### 发现并修复的问题

1. **调度器关停未收敛无人值守运行**
   - 问题：`app.py` 在 lifespan 退出时只 `stop()` 并 cancel 调度 tick 任务，已经由
     `SchedulerService` 创建的后台 `engine.chat(...)` 任务没有被取消或等待。服务关停时可能留下仍在
     运行的无人值守 agent，运行记录状态也可能与实际执行不一致。
   - 修复：新增 `SchedulerService.shutdown()`，关停时设置 stop event、取消所有 active run task 并
     `gather(..., return_exceptions=True)` 等待 `_run_chat` 走 `CancelledError` 分支，把 run 标记为
     `interrupted`。
   - 覆盖：新增 `test_scheduler_shutdown_cancels_active_runs`。
   - 提交：`d36c586e fix(scheduled-tasks): 关停时取消无人值守运行`

### 审查结论

- 调度器并发/原子性：`claim_due` 用条件 `UPDATE ... WHERE next_run_at <= now` + `rowcount` 抢占，
  tick 重叠时只有一个调用能推进 `next_run_at`。同一任务串行以 `scheduled_task_runs` 的
  `running + finished_at IS NULL` 为判据；启动恢复会把遗留 running 标为 `interrupted`。未发现重复触发
  或永久阻塞的实现缺陷。
- 无人值守运行：`create_session(intent=prompt, user_id=task.user_id, model=task.model)` 与
  `engine.chat(..., event_handler=None, model_override=task.model)` 链路正确；`skip_confirmations` 已通过
  per-run `tool_approval_override` 接入 `AutoApproveToolApproval`。创建会话、创建 run、chat 抛错都会落
  failed/interrupted 记录。
- 安全：REST 路由统一依赖 `get_current_user_id`，store 层读写均带 `user_id`；跨用户访问返回 404，不泄露
  归属。API token 走现有 `ApiKeyAuthMiddleware`，未发现 scheduled-task 专属越权入口。
- REST：`/calendar` 路由定义在 `/{task_id}` 之前，路由顺序正确；区间上限 92 天、单任务 occurrence 上限
  500，超限 422；非法 cron/timezone 返回 422。未发现枚举性能或错误码问题。
- 前端：`ScheduledTasksPage.tsx` 为 1044 行，低于当前 Python CI 行数限制且没有跨页面复用压力；本次不为
  体积做拆分。页面使用 TanStack Query，无 Zustand selector 新对象问题；未发现 useEffect 无限重渲染模式。
  cron 编译/反解析覆盖 Daily/Weekly/Monthly，外部自定义 cron 只读回显符合设计。前端按浏览器本地时区写入
  `timezone`，后端以该时区解释 cron 并以 UTC 返回时间，日历展示再转本地时间，链路一致。
- 需求覆盖：requirements.md 的 1.x、2.x、3.x、4.x、5.x 验收标准均已有对应实现或测试覆盖；高级设置里的
  “运行模式”按 design 已收敛为本期只保留 `model`，不作为缺口。

### 遗留项

- 无人值守运行在 `skip_confirmations=false` 时若默认审批策略要求人工确认，仍按引擎默认行为处理；这是设计
  中已记录的产品取舍，不是本次实现缺陷。
