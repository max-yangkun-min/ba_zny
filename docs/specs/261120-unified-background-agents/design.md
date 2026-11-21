# 统一智能体（子智能体 / 看板智能体 / 后台任务）架构设计方案

关联 Issue：[#4673](https://github.com/blade-hq/blade-agent/issues/4673)
设计基线：`fa0c39426f`（`main`）
参考源码：`~/GitHub/codex`（`bb5b9c6240`，`codex-rs` 多智能体 Thread 与 `UnifiedExecProcessManager`）
交付组织：**同一分支 `feat/unified-background-agents`，4 个正交原子切片累积 commit，汇总为 1 个非 draft PR 交付**（其中看板新写侧与 4 列读侧在同一 PR 内原子上线，不交付半成品中间版本）。

---

## 0. 设计目标、核心决策与硬性不变量

### 0.1 问题诊断
当前 Blade Agent 存在四套并行异步/子执行机制，各自维护生命周期、唤醒通道与恢复状态机：
1. **看板智能体（Agent Board）**：卡片、7 态 `TaskRunState`、4 态清理机、9 动作 `plan_task_run_recovery`、看板专用 `submit_result` 门禁、`REVIEW`（待确认）列硬门禁、进程内 waiter + `engine._chat` 观测重试。
2. **子智能体（`fork:Agent`）**：寄生在父 Session 同一条日志的临时子循环，允许子代理直接调 `AskUserQuestion` 挂起父工具调用，逼出 `child_pause` 双投影 + `child_resume` + `recoverChildren` 等跨循环状态机，且跑完即丢、无法按业务名复用。
3. **后台命令（`BgBash`）**：沙盒内 `setsid` 进程组，但完成通知拆成两条旁路（`background_scan.go` 走 `owner.go::StartClaim` 专用 `NotificationID` admission + `loop/run_step.go:60` 的 `TakeBackgroundNotifications` 直读文件写历史），绕开了现有 `chatqueue` 持久队列。
4. **PA Worker / 定时后台会话**：PA 已经使用独立持久 BA Session 运行 worker 并禁用 `AskUserQuestion`，但仍需在 `engine.ts` 里自行兜底传输与状态推断。

### 0.2 已确认的核心产品与架构决策

| 决策项 | 锁定口径 |
|---|---|
| **统一边界** | **1 个统一智能体载体 + 1 个独立命令进程 + 1 条共用持久通知队列与等待面**。不新建通用 Job 表。所有智能体（子智能体、看板智能体、PA Worker、定时唤起智能体）统一跑在「持久 BA Session + `chatqueue` 持久队列 + 普通 runner + 会话日志」；`BgBash` 保留沙盒侧进程组（`task_id` + `nonce` + PGID）独立所有权，完成回报与等待面接入统一通道。 |
| **命名与作用域** | **路径式全名寻址（如 `/root/财务口径核对`）+ 本期仅开放一层**：`spawn_agent(name="财务口径核对", ...)` 传入业务短名（段内禁止含 `/`），服务端统一规范化并持久化为路径全名 `/root/<业务名>`（预留未来多层嵌套 `/root/a/b` 扩展空间，**本期仍禁用子智能体再次 `spawn_agent`，不实现多层嵌套**）；工具入参用显式字段区分 `name`（兼容传 `/root/财务口径核对` 全名或当层短名 `财务口径核对`）与 `session_id`。权限锁在父会话内：`owner(user_id)` + `parent_session_id` + 继承父 workspace/工具边界，**不跨父会话复用、不新增权限状态机**。 |
| **极简状态（取消「待确认」）** | 子智能体执行态与看板列彻底统一收口：<br/>• 子智能体产品展示仅 **「运行中 / 已结束」** 两态（「已结束」自然涵盖「遇到卡点/有信息要问用户」和「已完成或失败到终态」两种情形，结论就在本轮最终输出/结束原因里；随时可发 follow-up 回到「运行中」）；注意产品两态仅用于展示，底层请求消费与执行终结仍严格认持久日志证据。<br/>• 看板彻底去掉「待确认（`REVIEW`）」列与看板专用 handoff 门禁，看板列统一收口为 **「待办（`todo`）/ 进行中（`running`）/ 已结束（`ended`）/ 已归档（`archive`）」**。 |
| **禁止子代理提问 + 提示词更新** | 新子智能体（含 `spawn_agent`、看板智能体）一律在 **schema 准备与工具执行两侧**禁用 `builtin:AskUserQuestion` 与 `spawn_agent`，并更新 RunSpec 固定系统提示词：明确其面向父智能体汇报、遇到卡点时总结进展与待决问题后正常结束本轮，等待父智能体在原子会话发 follow-up 续跑。 |
| **Worktree 隔离** | `spawn_agent` 提供显式参数 `isolation: "shared" | "worktree"`（默认 `"shared"`），由父智能体按需决定：普通子智能体显式请求 `"worktree"` 但目录不受 Git 管理时明确报错交父智能体决策；**看板任务**默认仍保留对非 Git/无 HEAD/detached 的有解释共享回退及同项目 shared 互斥（确保现有非 Git 项目可用）。 |
| **自动唤醒（直接走 `steer / queue msg`，零额外 loop 状态）** | **Agent loop 只保留 `steer / queue msg` 两种消息，不为系统通知造第三套投递状态机或专用取件点。** 所有完成通知（子智能体、看板、`BgBash`）一律带稳定 `client_request_id` 作为普通 **`steer message`** 走既有 `chatqueue` + `AppendInput` + `drainInputs()` 通道：<br/>① 父会话空闲 → 正常入队唤醒新回合（尊重用户 `paused=true` 手动暂停）；<br/>② 父会话运行中 → **直接走现有 `steer message` 策略**（允许正常 steer 注入与打断），不加额外分支；<br/>③ 父会话等待答 `AskUserQuestion` → 通知非 Answer，排队保留不打断答题；用户点确认提交答案恢复执行时，排队的 steer 通知直接跟着答案一起送进模型；<br/>④ 多子智能体同时完成 → 全部发 `steer message`，按稳定 `client_request_id` 去重，复用现有 per-session 队列串行与 `ClaimBatch`，零凑批状态机。<br/>（仅保留来源标记防止 PA 把异步通知误认作用户本人 `owner` 输入，不改变 agent loop 机制。） |
| **UI 形态（保壳渐进 + 只读看全文）** | 项目看板保留既有入口与左右详情布局（列收口为 4 列，在「已结束」卡片保留「继续追问」授权业务按钮）；普通聊天子智能体升级为可点开的持久子 Session，**第一版只读看全文**（所有外部写入口统一拦截，追加指令统一在主会话跟主智能体说）。 |

### 0.3 必须守住的硬性不变量
- **I-NO-JOB-TABLE**：不新建通用 Job 表，复用 `sessions`、会话 JSONL 与 `chatqueue`。
- **I-STREAM-HISTORY**：WebSocket（`log` 与旧 beta.4 `raw`）流式与 REST `/turns` 历史对系统通知与子会话产出一致投影；`GET /api/version` 保持免鉴权公开可读；不新增任何 SDK 版本校验。
- **I-PA（#4132 I1–I5）**：输入真实进入 runner 且重试不重复消费、运行/提问/恢复期间后续输入连续、工具与消息/附件持久发布、实时/历史/恢复终态一致、结果按持久请求/执行/问题归属；保留 PA `questions.ts:148` SQLite 事务、原生等待释放（`engine.ts:409`）与外部来源归属。
- **I-CROSS-HOST**：BA 与沙盒/BSS 可能跨机部署，按沙盒路由执行 Git 与 `BgBash` 远端探测/停止，校验沙盒 identity 与 `nonce`，失联时保持未知不误判 `lost`、不重跑副作用命令。
- **I-PY-LOOP & I-FIRST-SCREEN**：Python 不新增事件循环阻塞或事务内慢 IO；Web 生产构建首屏静态依赖与冷切换门禁继续通过（不得从共享消息组件静态引入看板详情）。

```mermaid
flowchart TB
  subgraph Parent["父会话（Root Session · 唯一指挥官）"]
    P_Ctx["ContextProjector 注入极薄子智能体清单<br/>(subagents:roster · form=diff · 压缩后重投)"]
    P_Tools["统一工具面：<br/>spawn_agent / send_message / interrupt_agent / wait"]
    P_Queue["chatqueue 持久队列（agent loop 只有 steer / queue msg）<br/>空闲唤醒 / 运行中直接 steer / 待答随回答一起进模型"]
  end

  subgraph Agents["统一智能体载体（持久 BA Session + 普通 Runner）"]
    A1["命名子智能体<br/>(parent_session_id + unique name<br/>禁 AskUserQuestion · 全外部写入口只读拦截)"]
    A2["看板任务智能体<br/>(卡片 ↔ 子 Session 绑定<br/>4 列: 待办 / 进行中 / 已结束 / 已归档)"]
    A3["PA Worker / 定时唤起智能体<br/>(保留各自产品账本与授权入口)"]
  end

  subgraph Proc["正交命令执行原语"]
    B1["BgBash 沙盒进程组<br/>(BSS/沙盒所有权 · task_id + nonce + PGID)"]
  end

  P_Tools -->|"spawn / send / interrupt"| A1
  P_Tools -->|"wait(ref, execution_id)"| A1
  P_Tools -->|"wait(command, task_id)"| B1
  A1 -->|"持久日志消费边界同事务写父队列"| P_Queue
  A2 -->|"绑定执行终态同事务更新看板与写父队列"| P_Queue
  B1 -->|"终态结果入队后标 notified (替两条旧路)"| P_Queue
```

---

## 1. 统一核心原语、Schema 与权限边界

### 1.1 四个最小原语（参考 `~/GitHub/codex` `multi_agents_v2`）

在 Go runner 与服务端提供统一原语，既作为主智能体内置工具，也供看板、定时任务等上层业务复用：

```text
spawn_agent(
  name: string,
  task: string,
  role?: string,
  model?: string,
  isolation?: "shared" | "worktree",         // 默认 "shared"
  history_policy?: "minimal" | "recent_summary", // 默认 "minimal"
  request_id: string
) -> { session_id, name, state: "accepted" | "running", execution_request_id, workspace_path, branch?, created: bool }

send_message(
  session_id?: string,
  name?: string,                              // session_id 与 name 二选一，避免模糊解析
  message: string,
  request_id: string
) -> { session_id, name, state: "accepted" | "running", queued_request_id }

interrupt_agent(
  session_id?: string,
  name?: string
) -> { session_id, name, acknowledged: bool }

wait(
  targets: Array<
    | { kind: "agent", session_id?: string, name?: string, execution_id?: string, request_id?: string }
    | { kind: "command", task_id: string, nonce?: string }
  >,
  timeout_seconds?: number                    // 有界上限，超时/取消不自动杀目标
) -> { items: Array<{ ref, state: "running" | "ended", execution_id?, summary?, end_reason?, error? }>, timed_out: bool }
```

- **返回态、`wait` 实例绑定与准入前终态**：
  - `spawn_agent` / `send_message` 诚实返回 `state: "accepted"`（已持久入队）或 `"running"`（已确认运行），不拿入队冒充已运行；
  - `wait` 必须绑定到**调用时选定的具体执行/请求实例**（`execution_id` 或 `request_id` 对 Agent、`task_id + nonce` 对命令），并按请求收据清晰区分三类事实，避免干等永远不会出现的 `run_end` 或被新 follow-up 串轮：
    1. 可重试或送达不确定（队列暂挂/瞬时恢复中）→ 仍视为未结束（`running`），不误报失败；
    2. **准入前不可恢复拒绝（如 `chat_queue_dispatch.go:549,585-611` 的确定性 prepare 拒绝）或启动前显式取消** → 以 `chatqueue` 持久请求终态与原 `request_id` 直接结算 `wait` 和最新看板 generation（通知父方时按 `subagent-req-notify:<child_session_id>:<request_id>` 去重，不虚构 `execution_id`）；
    3. **已准入执行** → 以绑定 `execution_id` 的业务 `run_end` 结算，且明确排除 `session_run_terminals` 中的 `waiting_for_input`（`ba/internal/runner/consumer/run_terminal.go:48,77`）作为可清理的业务终态（尤其升级遗留场景）。
  - 低并发 runner 槽位约束下（如父持有执行槽期间），`wait` 采用有界等待并在超时后返回清晰未完成反馈，绝不承诺必定同步完成，超时或取消也不杀目标子智能体或命令。
  - 若父智能体既调了 `wait` 拿到了终态结果、随后异步通知又到达队列，无需额外协调状态机去删除已入队通知（模型能自然识别同 `execution_id` 的结果）。
- **幂等创建与半成品恢复**：
  - 按 `(parent_session_id, create_request_id)` 持久唯一键保证创建幂等；重复请求校验核心意图（`name`、`isolation`、`task`、`role`、`model` 一致则返回已创建 `session_id`，任意项不一致时返回明确冲突错误，绝不悄悄采用新指令）；
  - **两步提交防空壳**：若子 Session 行已落库但 worktree 创建失败或初始任务尚未入队，不返回 `running`；同 `create_request_id` 重试先补齐未完成的 worktree/初始入队（使用确定性初始 `client_request_id = spawn-init:<session_id>`），确保绝不留下孤立空壳 Session；
  - 若同父下 `name` 已被其他请求占用，明确返回已有 `name` 与状态，引导父智能体用 `send_message(name=...)` 复用。
- **`history_policy` 明确约束**：
  - `"minimal"`（默认）：只传 `task` 及必要工作区上下文，不复制父会话历史或凭据；
  - `"recent_summary"`：仅传入截断限长的近期父对话摘要文本（不含敏感凭据或完整工具原始输出），通过标准 Context 注入，绝不整段复制父历史。

### 1.2 子会话 Schema 迁移与显式列同步（SQLite + PostgreSQL）
- **新增 1 个 Alembic revision**（同步更新 `host/src/blade_agent/host/db_models.py:21` `SessionRow` 与 `ba/internal/db/db.go:20` `RequiredRevision`），为 `sessions` 表新增显式列（非子会话统一存 `NULL`，严禁混用空串 `""`）：
  - `parent_session_id TEXT NULL`
  - `subagent_name TEXT NULL`（持久化规范路径全名如 `/root/财务口径核对`，段内不含 `/`；带 `CHECK (parent_session_id IS NULL OR (subagent_name IS NOT NULL AND length(trim(subagent_name)) > 0))` 显式非空约束，避免 SQL `CHECK` 对 `NULL` 放行）
  - `subagent_create_request_id TEXT NULL`（普通 `spawn_agent` 创建的子会话带非空检查，不允许多条 `NULL` 绕过幂等键）
  - `subagent_isolation TEXT NULL`（`"shared"` / `"worktree"`）
  - `subagent_readonly BOOLEAN NOT NULL DEFAULT FALSE`
- **双库一致局部唯一索引**（同一谓词同步声明 `sqlite_where` 与 `postgresql_where`，本期**在父会话生命周期内不释放子会话名**，避免归档后重名与旧 `create_request_id` 重试冲突）：
  - `uq_sessions_parent_subagent_name`：`UNIQUE (parent_session_id, subagent_name) WHERE parent_session_id IS NOT NULL`
  - `uq_sessions_parent_create_req`：`UNIQUE (parent_session_id, subagent_create_request_id) WHERE parent_session_id IS NOT NULL AND subagent_create_request_id IS NOT NULL`
- **Go 显式列同步与列表过滤**：
  - Go `ba/internal/host/sessions/reader.go:146` 与 `search.go:294` 走显式列清单：权限校验与 `subagents:roster` 优先走专用轻查询；若向通用 Session 详情公开 `parent_session_id`/`subagent_name`/`subagent_readonly`，同步更新列清单、`Scan`、响应 DTO、测试 fixture 与 Python `SessionRow` 映射；
  - 左侧普通会话列表、全局搜索、公开分享链接 `/api/share/{token}` **默认排除 `parent_session_id IS NOT NULL` 的普通只读子会话**（防止子会话刷屏侧栏或通过匿名分享泄露）；
  - 父会话删除时，先停止活跃子会话并走第 3.3 节破坏性回收边界清理受管 worktree，再删除子会话与父会话记录，不依赖 SQL `ON DELETE CASCADE` 裸删。

### 1.3 统一写权限与「只读看全文」边界（零新权限状态机）
- **外部只读统一能力判定**：对 `subagent_readonly == true` 的子会话，在服务端统一写入口守卫中**一次性拦截所有外部客户端写操作**（不能仅挡 `chat:send`），包括：
  - Socket.IO & REST 聊天/队列入口：`chat:send`、`chat:append`、`chat:queue:request`、`chat:queue:update/reorder/cancel/deliver/resume`（`ba/internal/server/chat_queue.go:44`）；
  - 交互控制写入口：提交 `AskUserQuestion` 回答、手动停止/压缩、分支切换/rewind/历史改写；
  - 严禁依赖客户端 payload 自报来源绕过检查。
- **区分各类授权调用方（不按 `parent_session_id != NULL` 一刀切）**：
  - **父会话工具**（`send_message`/`interrupt_agent`/`wait`）：服务端核验 `child.parent_session_id == caller_session_id && child.user_id == caller_user_id && !child_deleted`；
  - **看板任务继续追问**：走看板授权业务入口（`agent_board.py:2096` rework，校验项目成员与业务状态）；
  - **PA Worker / 定时任务**：继续走原有产品入口与归属校验，不置 `subagent_readonly=true`；
  - **子会话只读详情访问**：严格沿用 `RequireOwnedSession`（仅本人 `user_id` 可看），普通子会话绝不因同项目协作者可见而暴露全文；看板任务会话沿用现有项目成员权限口径。

### 1.4 子智能体提示词、工具双侧过滤与 `subagents:roster` Context
- **工具双侧硬过滤**：由于新子智能体是独立 Session 的 root run（不会自动走旧 `child.go` 分支），必须在 **准备侧**（`server/routes/internal_runner.py:348,806` 工具 schema 与准备入口）与 **Go 执行侧**（`ba/internal/runner/tools/dispatch.go:162,209` 及新增 `spawn_agent` 工具分发处）同时按子身份（`parent_session_id != NULL` 或看板任务会话）硬拦截 `builtin:AskUserQuestion` 与 `spawn_agent`（并核查恢复时的冻结工具清单与 `workflow:` 内部步骤不间接恢复禁用工具）。PA 的 `apps/personal-agent/server/blade.ts:176` 继续独立维护其角色工具集。
- **固定 `SystemPrompt` 职责段**：写入 `RunSpec` 固定系统提示词（`host/orchestrator/prompt.py:83,144` 同步更新父/子引导、工具名与技能说明，遵守单次 run `SystemPrompt` 不变原则）：告知子智能体其名称与父汇报关系，遇缺信息/需用户拍板时简明总结进展、已确认事实与待决问题后正常结束本轮，待父方后续发消息续跑。
- **`subagents:roster` Context contribution**：
  - 沿用 `ba/internal/runner/loop/run_admitted.go:217` 的 `ContextProjector` 与 `run_state.go:248` 的压缩后重投，使用稳定 source ID `subagents:roster`、`form="diff"`、固定排序（按创建时间/名称），**只在清单或状态变化时增量输出 diff**（清空时撤回旧项）；
  - 明确刷新时机：首次 `PrepareRun`、子智能体工具边界（`spawn_agent`/`send_message`/`interrupt_agent` 执行后）与压缩恢复重投时按持久状态重新计算 atom（避免只重投旧缓存 `r.atoms`）；
  - 每条摘要硬限字符预算（如 <=200 字符），无最终助手回复的终态展示本轮真实结束原因（如出错/被中断），绝不借用上一轮成功摘要。

---

## 2. 统一持久通知队列：系统通知就是 `steer message`（Agent Loop 只有 `steer / queue msg`）

### 2.1 原则：绝不在 Agent Loop 内发明第三种消息状态
**产品与架构裁定**：Go runner 的 agent loop **只保留 `steer` 与 `queue` 两种消息原语**，不为子智能体/看板/`BgBash` 的完成通知额外设计专用队列状态、专用流式拦截开关或独立取件点。完成通知直接以 `steer message` 走既有 `chatqueue` + `AppendInput` + `drainInputs()` 链路：

1. **统一入队与来源标记（不改 loop 状态机）**：
   - 所有完成通知以稳定 `client_request_id`（`subagent-notify:...` / `board-notify:...` / `bg-notify:...`）写入既有 `queued_chat_messages`，并附带轻量的来源信封（`source_kind: "subagent" | "board" | "bg_bash"`、`event_id`、来源 `session_id`/`task_id`、`execution_id`/`nonce`）；
   - 该来源标记仅用于两件明确的事：① 权限归属——确保 PA 不把子智能体/命令回报误判为「用户本人（`owner`）直接发言」去修改规则或用户记忆；② UI 呈现——在 `log` / `raw` / REST `/turns` 投影中正常标示来源（如附带跳转子会话/命令日志的链接）。**不引入第三套 loop 投递状态或额外过滤状态机。**
2. **四种父会话状态下的精确行为**：
   - **① 空闲（Idle）**：复用正常 `chatqueue` admission 唤醒父会话；抑制自动唤醒的唯一持久事实为 `session_message_queues.paused = true`（用户显式 `resume` 或发新用户消息解除暂停），**绝不把历史最近一次 `interrupted` 终态当作永久禁醒**。
   - **② 运行中（Running）**：**直接走现有 `steer message`（`chat_queue_delivery.go` → Redis `AppendInput` → `drainInputs()`）**，完全沿用现有 steer 策略（包括正常的流式打断与注入），不增加任何「系统通知禁止打断」的特殊分支或额外取件点。
   - **③ 等待用户答 `AskUserQuestion`（Waiting）**：
     - 通知入队为普通排队项，**不具备 `Answer` 或 `ReleaseNativeWait` 资格**（`chat_queue_dispatch.go:327,348` 原生等待下仅优先显式 Answer / ReleaseNativeWait），因此绝不打断等待或替用户答题；
     - 当用户提交答案并准入 answer run（覆盖 `chat_runtime.go:263` → `runner_answer.go:64` 与 `runner_history_handlers.go:81` 两条答案入口）后，落盘独立的 `ask_user_answer`，紧接着在进入模型调用前通过既有 `drainInputs()` / 排队 steer 消费将排队的完成通知与用户回答一并送入模型；
     - 完整保留 PA `apps/personal-agent/server/questions.ts:148,197` 的 SQLite 事务、问题归属与 `engine.ts:409` 的显式等待释放策略；区分旧未回答 `child_pause` 与正常 root 等待。
   - **④ 多个子智能体同时完成**：
     - 各自按独立稳定 `client_request_id` 写入 `chatqueue`（`store.go:204` 按 session 串行写、`store.go:398` 去重、`:747` 保留 `consumed` 行；**严禁重算不同摘要导致同键不同 payload**）；
     - 全部直接走 `steer message`——第一条唤醒空闲父会话，紧随其后的自然作为 steer 吃进当前或紧跟的下一轮，复用既有 `ClaimBatch` 与 runner writer 锁，**零凑批定时器或独立 broker**。

### 2.2 终态发布与消费的防丢故障边界
- **解决「子 `run_end` 已落盘、父队列未提交」的真实丢通知窗口**：
  - 不能只靠 `loop/run_exit.go:28` 尾部回调，也不能依赖会跳过 headless/waiter 的 `consumer/finalization.go:39`；
  - 改为在**现有持久日志消费/游标推进的同一 DB 事务内**，对匹配的终态 `run_end`（排除维护压缩 run、排除无关 run）调用事务内 `chatqueue` 写入原语将系统通知写入父队列并提交消费游标；Redis wake 信号在 DB 事务提交后发出（仅作加速提示，保留 `chat_queue_dispatch` 既有的 `recoverable scan` 与 `ReleaseDeliveries` 兜底）；
  - 边界兜底：若子 run 被拒绝/取消或无最终助手回复，通知携带明确 `end_reason`（不复用上轮摘要）；若父会话已删除，游标正常推进并跳过入队；若看板任务同时具备父关系与 `origin_session_id` 指向同一会话，按稳定去重键只投递一条通知，绝不双发；
  - **消费证据以日志落盘为准**：系统通知只有写入父会话 JSONL 并带稳定 `event_id` 后才将 `chatqueue` 行置为 `consumed`；日志写成功后崩溃由恢复路径按日志证据补结算而不重投。

### 2.3 `BgBash` 切换：删掉两条旧旁路，改成直接发 `steer message`
当前 `BgBash` 没走 `chatqueue`，而是各写了两套旁路代码：① 空闲时由 `ba/internal/runner/background_scan.go:23` 绕开队列直接往 `owner.StartClaim` 塞特制 `bg:` Run（仅主动唤醒 `succeeded`/`failed`）；② 运行中由 `ba/internal/runner/loop/run_step.go:60` 的 `TakeBackgroundNotifications` 直接扫盘并手插历史。

**统一改法（与子智能体/看板完全同一条路）**：
- `BgBash` 检测到确定终态后，直接发一条带稳定 `client_request_id = bg-notify:<task_id>:<run_nonce>` 的 **`steer message`**（写入 `chatqueue`，空闲自动唤醒、运行中直接 steer、等待答题时排队随回答进模型）；
- 仅在该 `steer message` 持久入队成功后再标记 `notified`（提交后、标记前崩溃靠同键幂等重试自愈）；
- **整片删掉旧旁路**：删除 `loop/run_step.go:60` 的 `TakeBackgroundNotifications`、删除 `ba/internal/runner/owner.go:38,44,74,206` 与 `run_admitted.go:241` 的 Bg 专用旁路 admission 分支。
- **唤醒策略显式锁定**：默认延续现有策略（仅 `succeeded`/`failed` 发 `steer message` 主动唤醒，`cancelled`/`lost` 保持状态可见但不主动惊醒；若产品需要 `lost` 唤醒可单独放开）。
- **升级窗口与既有契约保留**：
  - 去重先认旧历史 `notification_id`/`notification_ids`（`background.go:510`），再认新 durable receipt；升级时排空或兼容识别旧 Redis 队列里残留的 `bg:` 请求，绝不当空普通启动处理；不重解释历史 `bg:` ID；
  - 完整保留沙盒侧命令所有权：`tools/bg.go:91,133,162` 启动/预算/进程组、`background_api.go:177,389,434` 校验/停止/不可达处理、`agent-session.ts:1297` 与 `BackgroundTasksPill.tsx` 在 log/raw/历史/重连下的一致展示；
  - **跨机沙盒明确边界**：`background.go:235` 依赖宿主可见根，跨机部署时对非本机可读路径统一经 BSS 远端命令/读取契约获取结果与探测 PGID（校验沙盒 identity + `nonce`），网络失联无法证明死亡时保持「未知」，绝不回填 `lost` 或重跑命令。

---

## 3. 看板（Agent Board）彻底统一、存量迁移与安全回收

### 3.1 四列统一与存量数据迁移
- **新写入仅 4 态**：`todo`（待办）/ `running`（进行中）/ `ended`（已结束）/ `archive`（已归档）。
- **存量库升级迁移与一次性在途对账（Alembic 迁移内只改状态值，不发通知、不删文件、不改时间戳）**：
  - 完整旧状态别名映射（对照 `host/src/blade_agent/host/agent_board/models.py:17`）：`unassigned` / `not_started` → `todo`、`in_progress` → `running`、`review` / `in_review` → `ended`、`done` / `completed` → `archive`（**保留已人工结案语义**，不把旧已结案任务重新激活成可返工）、`archive` / `archived` 保持 `archive`；
  - **旧表非终态 run 一次性对账（绝不只等未来 `run_end`）**：`queued`/`starting`/`running`/`stopping` 属于旧 `agent_board_task_runs` 表的 **run 状态**（`models.py:9,29`）。启动时对历史遗留的非终态 run 执行一次性确定性对账（执行后无需再保留常驻 9 动作恢复机）：
    1. 绑定 `run_id` 在 `session_run_terminals` / 日志已有持久业务终态（非 `waiting_for_input`）但旧 waiter 尚未结算 → 直接按绑定 `run_id` 补结算卡片为 `ended`（不重发已发布的通知）；
    2. 仍在 runner 活跃持有有效执行的 `running`/`stopping` → 交由新终态消费者跟进至结束；
    3. 尚未准入提交 runner 的旧 `queued`/`starting`（或已无活跃执行且无终态记录）→ 显式终结旧 run 并将卡片置为 `ended`（展示清晰原因「升级中断，可点击继续追问」），保留工作区与历史，**绝不按「Session 存在」误判仍在运行**；
  - 无可用历史会话绑定的旧 `review` 任务在详情页提示「历史会话不可用」，不伪装续跑。
- **全栈同步落点（同一 PR 原子对齐）**：
  - Go 读与聚合：`ba/internal/host/agentboard/task_summary.go:25,40,77,110`（移除到期 `done` 折算 `archive` 的逻辑，统一 4 态计数）、`ba/internal/server/agent_board_task_summary.go:30` 与相关读接口；
  - Python 写与事件：`host/agent_board/`、`server/routes/agent_board.py:2070,2096,2114,2593,2747`、`_agent_board_task_runs.py`、`board:task` Socket 事件；
  - 前端与手写类型：`web/apps/web/src/components/agent-board/`（`api/types.ts:44,82`、`board-model.ts:55`、`BoardColumns.tsx`、`BoardList.tsx`、`TaskDialog.tsx:98`、`use-task-dialog.ts:283`、任务树/过滤/侧栏与待办入口）。

### 3.2 业务操作语义：继续追问、用户任务与解除看板专用门禁
- **保留看板「已结束 → 继续追问」授权业务按钮**：沿用 `server/routes/agent_board.py:2096`（放宽 L2114 仅限 `review` 改为允许 `ended`，移除 L2593 必须 `review→done` 门禁），通过授权 rework 入口以独立 `request_id` 向原持久 Session 追加指令并记录操作者（无需强依赖 `origin_session_id`，与普通只读子会话的 UI 隔离清晰区分）；
- **人工任务与防伪造**：非智能体任务（指派给成员）仍支持手动标记「已结束」与「归档」；智能体任务的「进行中 / 已结束」由真实准入与绑定执行的终态驱动（按最新 generation 防旧终态覆写），不允许拖拽列伪造执行结果，归档独立于成功/失败；
- **精准移除门禁（不误伤通用能力）**：仅移除看板专用 handoff 门禁（`server/runner_validators.py:33` 与 `task_workspace.py:242` 的完成阻断），**严禁误删 `ba/internal/runner/tools/dispatch.go:215` 的通用 headless structured result 契约**（供其他 headless 调用方与回放继续使用）。

### 3.3 Worktree 策略、脏改动保护与破坏性回收边界
- **普通 `spawn_agent` vs 看板默认策略**：
  - 普通子智能体调用 `spawn_agent(isolation="worktree")`：非 Git / 无 HEAD 时明确报错，由父智能体决定改用 `shared` 或初始化 Git；
  - **看板任务**：保留 `host/agent_board/task_workspace.py:144` 对非 Git / 无 HEAD / detached / dirty / conflict 的**有解释共享回退**与同项目 shared 执行互斥（保留项目子目录、base/target branch 与 repo identity；成功建 worktree 的独立任务并行执行不被连带串行），按沙盒路由执行 Git；若因从 HEAD 派生看不到未提交修改，仅向模型与界面提供提示而非阻断结束。
- **成果可见性与脏改动防误删**：
  - 解除 `validate_task_handoff` 阻断后，任务结束时同步采集并展示**分支提交 diffstat + 未提交/未跟踪改动状态**（不只看 commit）；
  - 归档或删除任务时，若 worktree 存在未提交/未跟踪改动，**默认保留工作目录并明确提示用户确认清理**（保留分支不自动 merge），并在项目工作区/清理列表保留可找到的路径与显式清理入口（即使删除卡片也不留无主孤儿目录），杜绝默默丢掉唯一工作成果。
- **保留最小破坏性回收安全边界（删除多阶段 cleanup FSM）**：
  - 删除 `_PENDING_SETTLEMENTS`、`cleanup_lease_until`、`BLOCKED`、`plan_task_run_recovery` 9 动作猜测机与进程内 `engine._chat` 观测重试；
  - 但任何真正删除 worktree 的路径（任务归档确认清理、任务删除、父会话删除、项目删除），必须守住一条**最小安全边界**：先禁止该子会话接收新输入 → 核对绑定执行已终结、队列为空、无活跃 runner lease 且无运行中 `BgBash` → 在既有准入/资源互斥边界内重验后执行回收（**严禁在 stop ACK 后立刻删目录**）。

---

## 4. 旧 `fork:Agent`、`workflow:`、`replay` 与 PA 兼容边界

1. **`workflow:run` 固定流程引擎零影响**：`ba/internal/runner/loop/run_tools.go:93` 与 `workflow.go:328` 保留其原有内部同步子步骤（返回值、错误、取消与并发语义），不改走对话型 `spawn_agent`。
2. **旧 `fork:Agent` 分态平滑退场**：
   - **新流量**：更新 `host/orchestrator/prompt.py`、工具注册与技能说明切至 `spawn_agent` / `send_message` / `interrupt_agent` / `wait`；
   - **已结束历史**：保留 Go `projections`（raw/log/REST）与 SDK `shared/projection/history.ts:353` 对历史 `child_pause` / 子 loop 的只读渲染不崩；
   - **未回答旧 `child_pause` 与升级时在途旧 `fork` 执行**：`runner_answer.go:128` 既有 `ErrOldChildQuestion` 仅拒绝作答而不终结等待；因此对历史已暂停的旧 `child_pause` 卡片与升级时在途旧执行，统一提供显式退出方案——在途路径排空或显式中断终结，已暂停旧卡片标为可显式结束/继续新输入并给出清晰提示，绝不留一张永远等待回答的死卡。
3. **回放模式（`replay.py`）保护**：
   - `host/src/blade_agent/host/orchestrator/replay.py:574` 与 `chat_queue_dispatch.go:530`：历史回播不触发真实的 `spawn_agent` 或向父会话重发系统通知，不把系统通知计成用户回合；执行旧录制工具的回放模式保留旧 `Agent` 工具别名边界，不将旧 `Agent` 参数悄悄映射到新工作区。
4. **Personal Agent（PA）保护**：
   - PA Worker 继续通过 SDK 与原有业务入口运行，完整保留 `#4132` I1–I5、SQLite 活动账本、`send_user_message` 发布收据、`questions.ts:148` 事务、`engine.ts:409` 显式释放等待、`event-subscriptions` 与连接器补授权。

---

## 5. UI 变化全景（保壳渐进 + 普通子会话只读看全文）

| 界面位置 | 变化点 | 不变点 |
|---|---|---|
| **项目看板（`AgentBoardPanel` / `BoardColumns` / `BoardList`）** | 5 列收口为 **4 列：「待办 / 进行中 / 已结束 / 已归档」**；卡片摘要展示绑定子 Session 最近回复或真实结束原因（含未提交改动提示）；「已结束」卡片提供授权「继续追问」与「归档」操作，移除 `review→done` 报错门禁。 | 列表/列看板/任务树切换、成员与智能体指派、项目侧栏、项目 `GitHistoryPanel` 全部保留。 |
| **任务详情（`TaskDialog`）** | 左侧展示描述、最近摘要、分支/脏改动提示与「查看完整执行过程」入口（进入绑定子 Session）；支持在「已结束」态发起「继续追问」（走授权 rework）。 | 左右双栏布局、评论区、负责人/时间信息区保留。 |
| **普通聊天中的子智能体** | 工具卡按**业务名称**展示（如 `财务口径核对 · 运行中 / 已结束`），点击打开独立持久子 Session **只读全文视图**（可看完整消息、工具输入输出与产物，**无输入框**，底部提示「如需补充要求或继续推进，请在主对话中回复」）。不再产生跨层嵌套子提问卡。 | 主聊天消息流、主会话 `AskUserQuestion`、输入框旁 `BackgroundTasksPill` 后台命令入口全部保持原样。 |
| **共享 SDK / 多宿主（Web / 扩展 / 嵌入）** | 子会话只读态、系统通知投影与命名子智能体卡片先沉淀进 `@blade-hq/agent-client` / `@blade-hq/agent-react`，再由内置 Web、扩展与嵌入式 `<blade-chat>` 共用；严禁从共享消息组件静态引入看板详情以保首屏体积。 | `AgentSession` 公开方法不破坏性变更；同步更新 `python_routes.json`、统一 OpenAPI 与 `gen:types`。 |

---

## 6. 单 PR 实施切片规划（同分支正交 commit）

1. **切片 1：Schema 迁移、子会话原语与 `steer` 通知队列通道**
   - Alembic revision（SQLite/PG 局部唯一索引 + `RequiredRevision` + Go 显式列同步）；
   - Go runner `spawn_agent`/`send_message`/`interrupt_agent`/`wait`、`subagents:roster` Context contribution、RunSpec 固定提示词、双侧工具拦截、全外部写入口只读守卫；
   - 完成通知直接作为 `steer message` 走既有 `chatqueue` + `AppendInput` + `drainInputs()`（不给 agent loop 新增第三种消息状态），补齐持久日志消费同事务投递、来源标记（保 PA 权限与 UI 投影）及 `AskUserQuestion` 回答恢复后把排队 steer 一并送入模型。
2. **切片 2：`BgBash` 切换至统一持久收件与 `wait`**
   - 同时替换 `background_scan.go` 与 `loop/run_step.go:60` `TakeBackgroundNotifications` 两条旧路，改为 durable enqueue 后标 `notified`，删除 `owner.go` 与 `run_admitted.go:241` Bg 旁路；
   - `wait` 接入 `command(task_id, nonce)`，保留跨机 BSS 探测、旧 `bg:` 排空兼容与 `BackgroundTasksPill` 契约。
3. **切片 3：看板 4 列统一、存量迁移与安全回收边界（后端）**
   - 看板枚举收口为 `todo/running/ended/archive` 与存量 `review→ended`/`done→archive` 迁移，同步 Go `agentboard/task_summary.go` 与 Python `agent_board.py`；
   - 看板派发/停止/通知切入统一子 Session + 系统通知队列，放宽 rework 至 `ended`、删除看板专用 `runner_validators.py:33` 门禁（保留通用 headless result）与多阶段 cleanup FSM，保留最小破坏性回收边界与脏改动保护。
4. **切片 4：SDK、多宿主与 Web UI 适配（随切片 3 同一 PR 发布）**
   - `@blade-hq/agent-client`（`gen:types` + 系统通知/子会话投影）与 `@blade-hq/agent-react`（只读子会话视图与业务名卡片）；
   - `apps/web` 看板 4 列组件、手写类型、`TaskDialog` 继续追问与归档适配；验证扩展、嵌入宿主及首屏冷启动门禁。

---

## 7. 验收证据矩阵

1. **双库迁移与权限隔离**：SQLite 与 PostgreSQL 分别从旧 head 升级；验证并发同名拒绝、同 `create_request_id` 幂等与不同参数冲突拒绝、半成品重试补齐、父删/项目删回收边界、旧 `review`/`done`/在途任务（特别覆盖「升级前终态已被消费但卡片未结算」及「旧 `queued`/`starting` 未提交 runner」两条）迁移及 Go/Python/前端计数一致；验证只读子会话对 `chat:send` + `chat:queue:*` + 停止/压缩/历史改写全入口拒绝，而看板授权 rework 与 PA 原入口正常。
2. **真实存储 + Runner + 日志通知链路**：覆盖空闲、运行中直接 `steer` 注入、等待 `AskUserQuestion`（不打断答题，用户点确认后答案与排队 steer 一起进模型）、手动暂停队列、3 个子智能体同时完成、确定性 prepare 拒绝与启动前取消；注入「写入父队列前崩溃」「入队后未唤醒」「写历史后未结算」窗口验证幂等不丢不重；证明真实模型输入、流式/历史投影一致、无并行双 root run、来源标记防止 PA 误判为 `owner` 输入；执行 `tests/test_pa_wait_real_path.py` 并补充真实持久路径新通知回归（验证答题窗口下 PA 允许的后台事件与答题后下一条输入连续）。
3. **跨机 `BgBash` 与看板边界**：验证 `BgBash` 跨机启动/预算/停止/断联重连、升级前后单次回报与 `BackgroundTasksPill` 刷新一致；看板验证非 Git 回退、项目子目录、多 worktree 并行、未提交脏改动保留提示、续跑 generation 隔离与运行中归档/删除不误回收；验证 `workflow:run` 同步子步骤、旧 `child_pause` 只读渲染、`replay.py` 实际回放与通用 headless structured result 零退化。
4. **多宿主与构建门禁**：新旧 SDK（`log` 与 beta.4 `raw`）实测实时、重连、REST `/turns`；内置 Web、扩展、嵌入式 `<blade-chat>` 验证只读视图与来源跳转；执行 `python_routes.json` 校验、OpenAPI + `gen:types:check`、`pnpm --filter web build` + 首屏静态依赖与冷切换检查，确认 `GET /api/version` 免鉴权公开可读。
