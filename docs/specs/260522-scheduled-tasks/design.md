> 会话模板机制及旧字段已退出；本文相关描述仅为历史设计，当前身份与升级方案见 [退出设计](../261012-remove-session-template-fields/design.md)。

# 技术设计 — 定时任务（Scheduled Tasks）

## 1. 架构概览

定时任务功能新增三层：

```
Web /scheduled 页面 (Calendar + Tasks + 新建弹窗)
        ↓ REST
server/routes/scheduled_tasks.py   ← 外部接口 + Web 共用，token / cookie 双鉴权
        ↓
ScheduledTaskStore (SQLite CRUD)        SchedulerService (每分钟 tick)
        ↓                                       ↓ 触发
   .sessions.db                          engine.create_session → engine.chat（无人值守）
```

后端全部落在 `server/` 模块，与现有「用户 token 机制」（`api_keys.py` + `api_key_middleware.py`）
保持同构：token 相关基础设施一直就在 `server/`，定时任务是 token 邻接的基础设施，沿用此惯例，
避免跨 host/server 的额外装配。Web 改动落在 `web/`。

## 2. 数据模型（D-10）

在现有 `.sessions.db` 新增两张表，由 `ScheduledTaskStore.__init__` 自建 schema
（参考 `SessionIndex._ensure_schema` / `_ensure_column` 的自包含建表模式）。

### 表 `scheduled_tasks`

| 字段 | 类型 | 说明 |
|------|------|------|
| `id` | TEXT PK | uuid hex |
| `user_id` | TEXT NOT NULL | 归属用户，建索引 |
| `title` | TEXT NOT NULL | 任务标题 |
| `prompt` | TEXT NOT NULL | 触发时发给 agent 的 prompt |
| `cron` | TEXT NOT NULL | 标准 5 段 cron 表达式 |
| `timezone` | TEXT NOT NULL | IANA 时区名，默认 `Asia/Shanghai`，解释 cron 用 |
| `enabled` | INTEGER NOT NULL | 启用开关，1=启用 0=关闭 |
| `expires_at` | TEXT NULL | 过期时间（ISO8601 UTC），null=永不过期 |
| `skip_confirmations` | INTEGER NOT NULL | 1=运行时工具调用自动放行 |
| `model` | TEXT NULL | 高级设置：模型 override，null=默认 |
| `next_run_at` | TEXT NULL | 下次触发时间（ISO8601 UTC），调度器维护 |
| `last_run_at` | TEXT NULL | 上次触发时间 |
| `created_at` / `updated_at` | TEXT NOT NULL | ISO8601 UTC |

索引：`(user_id)`；`(enabled, next_run_at)` 供调度器扫描。

### 表 `scheduled_task_runs`

| 字段 | 类型 | 说明 |
|------|------|------|
| `id` | TEXT PK | uuid hex |
| `task_id` | TEXT NOT NULL | 关联 `scheduled_tasks.id`，建索引 |
| `user_id` | TEXT NOT NULL | 冗余存储便于隔离查询 |
| `session_id` | TEXT NULL | 本次触发新建的会话 ID；skipped 时为 null |
| `status` | TEXT NOT NULL | `running` / `completed` / `failed` / `skipped` |
| `error` | TEXT NULL | 失败时的错误摘要（截断） |
| `triggered_at` | TEXT NOT NULL | 触发时间 |
| `finished_at` | TEXT NULL | 结束时间 |

`ScheduledTask` / `ScheduledTaskRun` 用 `@dataclass(frozen=True)` 表达，仿 `ApiKeyRecord`。

## 3. 调度器（D-02 / D-03 / D-05）

`SchedulerService`（`server/scheduler.py`）：

> **单进程假设**：本方案假定 server 以单个 uvicorn worker 运行（项目现状）。多 worker /
> 多实例会重复调度。本期不做分布式锁；如未来要扩多实例，再在 `scheduled_tasks` 上加
> `locked_until` / `owner` 字段做 lease。该假设在设计中显式记录。

- **tick 循环**：`asyncio` 协程，每 60 秒醒一次。由 `app.py` 的 `_lifespan` 在 `yield` 前
  `asyncio.create_task` 启动，`finally` 里 cancel + await，与现有 `run_flush_loop` 完全同构。
- **原子抢占（必须）**：到点判定不能「先查后改」。每个 tick 对每个候选任务在**单条 SQL / 单事务**里
  做抢占式推进：`UPDATE scheduled_tasks SET next_run_at=<新值>, last_run_at=now
  WHERE id=? AND enabled=1 AND next_run_at<=now AND (expires_at IS NULL OR expires_at>now)`，
  以 `rowcount==1` 判定本 tick 抢到该任务的触发权，再创建 run。这样即使 tick 重叠或重启边界
  也不会重复触发。
- **next_run 计算**：用 `croniter` 按任务 `timezone` 计算「严格大于 now 的下一个 cron 时刻」，
  转 UTC。抢占 SQL 里写入的就是这个新值。任务创建 / 更新 cron / enable 时也重算一次。
- **错过不补跑（需求 2.4）**：next_run 一律基于「当前时间」往后算，不基于上一个计划点，
  停机期间错过的点被自然跳过。
- **串行防并发（需求 2.5）**：以**数据库为主判据** —— 抢占成功后、创建 run 前，查
  `scheduled_task_runs` 是否存在该 `task_id` 的未结束 `running` 记录；存在则写一条
  `status=skipped` 的运行记录并跳过，不启动新会话。可选用
  `engine.chat_orchestrator.running_tasks` 交叉确认，但不作为主判据。
- **启动恢复（必须）**：`SchedulerService` 启动时把所有遗留的 `status=running` 运行记录
  （对应 session 在 engine 里已不在运行）标记为 `interrupted`，否则重启后旧 running 记录
  会永久阻塞同一 task 的后续触发。
- 调度器对 `croniter` 解析失败、`create_session`/`chat` 抛错均 swallow 并落 `failed` 运行记录，
  单个任务出错不影响 tick 循环存活。

## 4. 触发执行：无人值守运行（D-04 / 需求 3）

### 真实接口签名（Codex 审查核对）

- `engine.create_session(intent="", *, user_id=None, model=None, template_id=TemplateId.DEFAULT,
  pre_init_hook=None) -> str` —— **没有 `mode` 参数**，故数据模型已移除 `mode` 字段，
  高级设置本期只保留 `model`。
- `engine.chat(session_id, message, *, model_override=None, thinking_override=None,
  branch_tip=None, event_handler=None, askuser_answer=None, registry_token=None) -> ChatResult`
  —— `event_handler=None` 即无人值守；`model_override=task.model` 可用。
- chat 并发约束：`ChatOrchestrator` 以 `session_id` 为 key 串行，同一 session 重复运行抛
  `RuntimeError`。定时任务每次新建 session，engine 层天然不互斥；**同一 scheduled task 的串行
  必须由调度器自己用数据库 run 状态保证**（见第 3 节）。

### 触发流程

触发一个任务时 `SchedulerService` 执行：

1. `engine.create_session(intent=task.prompt, user_id=task.user_id, model=task.model)`
   新建独立会话（每次触发都新建，D-04）。
2. 写 `scheduled_task_runs` 一行，`status=running`，记 `session_id`。
3. `asyncio.create_task` 后台跑 `engine.chat(session_id, task.prompt, event_handler=None,
   model_override=task.model, tool_approval_override=<见下>)`。

### skip_confirmations 的落地路径（必须明确，D-08）

BA 的工具审批是 `ToolApproval` 协议，在 `agent_loop()` 内被调用，目前是 `Engine` 构造期
注入到 `ChatOrchestrator` 的全局字段，`engine.chat(...)` 无 per-call override。hooks 的
`PreToolUse` 只能 allow/deny，不能绕过 `ToolApproval` 的 `ASK_USER`，不能当 skip 实现。

**committed 改造路径**（不是「实现阶段再定」）：为 chat 链路加 per-run 审批 override。

- `ChatRequest` / `ChatService.__call__` / `ForkResumeMixin._chat` 增加可选参数
  `tool_approval_override: ToolApproval | None`。
- `ChatOrchestrator._run_chat` 调 `agent_loop` 时用
  `tool_approval = request.tool_approval_override or self._tool_approval`。
- 新增 `AutoApproveToolApproval`：所有 `check(...)` 返回 `APPROVE`。
- 调度器触发时：`skip_confirmations=1` → 传 `AutoApproveToolApproval()`；
  `skip_confirmations=0` → 传 `None`（用引擎默认审批策略）。

无人值守场景下若默认策略产生 `ASK_USER`，本期按引擎默认行为处理（不为定时任务额外造交互），
该取舍记入 review.md。

4. chat 协程结束：成功 → run 置 `completed`；抛异常 → 置 `failed` + `error` 摘要（截断）；
   同时更新任务 `last_run_at`（已在抢占 SQL 里写过，可只在此补 run 终态）。

## 5. REST API（D-06 / D-07 / 需求 4）

新路由文件 `server/routes/scheduled_tasks.py`，`APIRouter(prefix="/api/scheduled-tasks")`。
所有端点 `Depends(deps.get_current_user_id)` —— 该依赖经 `authenticate_request`，
对 token（`ApiKeyAuthMiddleware` 注入）与 cookie 一视同仁，因此外部接口与 Web 自动共用同一套
（D-06）。所有读写都带 `user_id` 过滤，天然跨用户隔离（需求 4.4）。

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/scheduled-tasks` | 列出当前用户全部定时任务 |
| POST | `/api/scheduled-tasks` | 创建；校验 cron 合法（需求 4.7） |
| GET | `/api/scheduled-tasks/{id}` | 详情 |
| PATCH | `/api/scheduled-tasks/{id}` | 修改任意字段（含 `enabled`） |
| DELETE | `/api/scheduled-tasks/{id}` | 删除（连带删除其运行记录） |
| POST | `/api/scheduled-tasks/{id}/start` | 便捷开关：`enabled=1`（D-07） |
| POST | `/api/scheduled-tasks/{id}/stop` | 便捷开关：`enabled=0` |
| GET | `/api/scheduled-tasks/{id}/runs` | 该任务运行记录列表 |
| GET | `/api/scheduled-tasks/calendar?from=&to=` | 给定区间内所有任务的触发时刻（日历用） |

- cron 非法 → 422，错误信息明确（需求 4.7）。
- `{id}` 不存在或不属于当前用户 → 404（不泄露归属）。
- `calendar` 端点服务端用 `croniter` 在 `[from, to]` 区间枚举每个任务的触发时刻，
  返回 `[{task_id, title, occurrences: [...]}]`，前端只渲染不算 cron。
  **区间上限 92 天、单任务 occurrences 上限（如 500）**，超限返回 422，
  防止外部 API 用高频 cron + 大范围查询拖垮服务。
- Pydantic 请求/响应模型仿 `routes/api_keys.py` 风格。`cron` 字段不直接暴露友好选择器概念，
  友好选择器↔cron 的转换全在前端（D-01）。

`deps.py` 新增 `get_scheduled_task_store()`、`get_scheduler()`；`init_deps` 中构造 Store，
`app.py` 注册 router 并在 lifespan 启停 `SchedulerService`。

## 6. Web 端（需求 5）

技术栈沿用：React 19 + Wouter 路由 + Tailwind 4 + TanStack Query（数据获取）+ Zustand（必要时）。
遵守 CLAUDE.md：不滥用 `useEffect/useRef`，Zustand selector 不返回新对象。

### 数据层（`web/packages/core`）

- 新增 `scheduled-tasks` API client：封装上述 REST 端点。
- 新增 arktype schema 描述 `ScheduledTask` / `ScheduledTaskRun` / 日历响应。
- 数据获取一律走 TanStack Query（`useQuery` 列表/详情/日历，`useMutation` 增删改 + start/stop）。

### 页面与组件（`web/apps/web/src`）

- `/scheduled` 路由（`App.tsx` 注册，参考现有 `/plan-dev` 等路由），页内「Calendar / Tasks」Tab。
- **Calendar 视图**：按月网格，单元格标出当天有触发的任务；上一月/下一月/今天导航；
  数据来自 `/calendar` 端点。月网格用纯计算实现（若项目已有 `date-fns` 则复用，否则纯 JS 算）。
- **Tasks 视图**：列表展示标题、周期友好描述（cron→人话）、启用状态开关、下次触发时间。
- **New / Edit 弹窗**：标题、周期选择器（Daily/Weekly/Monthly + 日 + 时间，前端编译为 cron，D-01）、
  可选过期日期、prompt、Skip confirmations 开关、Advanced settings 折叠区（本期仅 model 选择）。
  视觉对齐用户提供的 Manus 截图（深色弹窗、三段式 Schedule 选择、Save/Cancel）。
- 任务行可展开查看运行记录，点某次运行跳转到对应会话页。

### 友好选择器 ↔ cron（D-01）

前端只支持三种周期，转换是确定的字符串拼接，无需引入 cron 库：

- Daily `HH:MM` → `M H * * *`
- Weekly 周X `HH:MM` → `M H * * D`
- Monthly D 号 `HH:MM` → `M H D * *`

编辑回显时按同样规则反解析；无法落入三种模式的 cron（理论上只有外部接口能造出）
回显为只读的原始 cron 文本。

## 7. 依赖变更

- `server/pyproject.toml` 新增 `croniter`（cron 解析，成熟稳定）。
- Web 端若 `date-fns` 已在依赖则复用，否则月历用纯 JS 计算，不强行新增依赖。

## 8. 测试策略

- `ScheduledTaskStore`：CRUD、用户隔离、schema 自建的单测。
- cron 校验 + `next_run` 计算 + 过期跳过的单测（可注入固定 now）。
- 调度器串行防并发（需求 2.5）：模拟上次仍 running 时触发 → 断言写 skipped。
- REST：token 鉴权、跨用户访问 404、cron 非法 422、start/stop 改 enabled。
- 触发执行：用 fake engine 验证 create_session + chat 被调用、运行记录状态流转。
- 单文件均控制在 1500 行以内（CI 约束）；`scheduled_tasks.py` 若偏大则拆 `models` 辅助模块。

## 9. 安全考虑

- 外部接口完全复用 `sk-blade-*` token 机制，不新增凭据通道；无 token → 401。
- 所有 Store 查询强制 `user_id` 过滤，杜绝越权（需求 4.4）。
- `prompt` 由用户自己提供、在自己的会话/工作区里跑，权限边界与用户手动发起会话一致。
- `skip_confirmations` 仅放行工具审批，不提升任何系统权限；属用户对自己任务的显式授权。
- 运行记录的 `error` 字段写库前截断，避免超长堆栈撑爆存储。

## 10. 任务拆分预览

1. 持久化层（Store + 模型 + schema + cron 校验）
2. 调度器 + 无人值守运行 + lifespan 集成
3. REST API（CRUD + start/stop + runs + calendar）
4. Web 数据层 + Calendar/Tasks 视图
5. Web 新建/编辑弹窗 + 启停/删除/运行记录查看

详见 `tasks.md`。
