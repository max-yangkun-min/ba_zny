# 统一规划模式与执行进度图（Plan / Todo 合一）架构设计方案

关联 Issue：[#4676](https://github.com/blade-hq/blade-agent/issues/4676)
设计基线：`fa0c39426f`（`main`）
前置假设：以 [#4671](https://github.com/blade-hq/blade-agent/issues/4671)（三期简化）与 [#4673](https://github.com/blade-hq/blade-agent/issues/4673)（统一命名持久子智能体 `/root/<name>` + `steer message` 唤醒 + 4 列看板）为已就绪前提。
交付组织：**同一分支 `feat/unified-plan-mode`，3 个正交原子切片累积 commit，汇总为 1 个非 draft PR 交付**。

---

## 0. 问题诊断、产品目标与防过度设计红线

### 0.1 现状核心痛点
当前仓库同时维护两套彼此割裂、互相打架的计划机制：
1. **规划模式（`PLAN.yaml` + 影子 LLM `meta:plan`）**：依赖工作区磁盘文件 `PLAN.yaml`、`tools/plan_yaml.go` 强制字段校验与数字编号重写、`PlanMutex` 并发文件锁，以及执行期每步拉起的第二个后台影子 LLM（`ba/internal/runner/plan/progress.go` + `loop/run_review.go`）读截断的 40 条消息去猜进度（高费用、30s 收尾等待、易误勾）。
2. **执行期 Todo 清单（`update_plan`）**：`ba/internal/runner/tools/builtin.go:213` 硬编码规划模式不可用、限制最多 1 个 `in_progress`（无法表达 `#4673` 并行子智能体），且纯线性展示缺乏视觉呈现力。
3. **Session 级粘性锁死**：一旦某个 Session 写过 `PLAN.yaml`，后续规划完成或用户在同一会话切换新话题后，仍受旧磁盘文件与模式状态残留影响，导致不再出新进度视图或被旧计划锁死。

### 0.2 产品目标与已确认决策

| 决策项 | 锁定口径 |
|---|---|
| **Plan 与 Todo 彻底合一** | 废除 `PLAN.yaml` 文件抢写、废除后台影子 LLM `meta:plan`、废除规划与 `update_plan` 双轨分裂；全局只保留**一套单一结构化 `PlanDocument` 模型**、**唯一规范持久记录 `plan_update`** 与 **2 个极轻工具（`plan_set` + `plan_mark`）**，数据直接存储在会话分支历史（JSONL），天然随分支/rewind 演化并满足 `stream == history` 一致。 |
| **「要不要等用户确认」零歧义** | 100% 由用户是否打开 **「规划模式」开关**决定：<br/>• **打开规划模式（`mode="planning"`）**：严格执行只读白名单 + `plan_set` 画图陪用户多轮自然语言改图；节点呈草稿态，界面明确呈现 **「确认并开始执行」** 按钮（显式用户批准绑定 `session_id + branch_tip + plan_id + revision`），绝不靠模型自报、关键词正则或子智能体 steer 解锁执行。<br/>• **未开规划模式（普通执行）**：**绝不停下来等确认**，界面无确认按钮；复杂多步任务开跑时智能体直接调 `plan_set`（直接 `phase="executing"`）并边做边 `plan_mark` 打勾；简单问答不调用。 |
| **按任务覆盖、换话题不卡死** | `Plan` 绑定会话当前有效分支上的最新活跃 `plan_id`：全部叶子节点终结后 `phase="completed"` 收起；同 Session 换新话题时，新复杂任务自动或显式（`replace: true`）生成新 `plan_id` 覆盖活跃图，旧图留在历史回合可回看，简单对话不调 `plan_set` 不挡路。 |
| **图结构与自适应酷炫动效** | 单一数据同时支持 `parent_id`（最多 2 层阶段/子步骤）与 `depends_on`（并行分支与汇聚 DAG），采用**稳定语义 `id`** 驱动增量动效。**唯一共享自适应规则**：非规划草稿态且无层级、无真实并行、无绑定 `agent`、纯线性节点数 `<= 4` 时默认收为底部轻量进度条（可一键展开大图）；其余情况（规划草稿、含阶段、含并行分支、绑定子智能体或节点数 `>= 5`）自动展开酷炫流程图。 |
| **与 `#4673` 子智能体精确联动** | 节点可选关联 `agent: "/root/<name>"` 及对应执行身份（`execution_id`/`request_id`）：仅当该绑定执行处于已确认 `running` 且节点/图未终结时叠加呼吸流光装饰，点击经 `#4673` 已授权接口进入**只读全文视图**；最终节点状态与 `note` 永远以 `plan_update` 持久记录为准。 |
| **与 `workflow:run` 划清边界** | `Plan` 是本次任务的动态作战图，**绝不强绑 `workflow:run` 固定流程引擎**；固定流程 `flows/*.yaml` 保持独立不变。 |

### 0.3 防过度设计红线与平台不变量
- **I-GO-FIRST（新功能全做在 Go，Python 只做减法）**：`plan_set` / `plan_mark` 的工具定义与执行、规划只读白名单最终裁决、显式批准准入与原子落盘、`session:plan` Context 生成与压缩重投、`sessions.plan_summary` SQL 摘要更新、以及 `log`/beta.4 `raw`/HTTP `/turns` 投影，**全部在 Go（`ba/`）内独立完成，绝不为 Plan 能力新增任何 Go→Python 回调或 Python 业务实现**。Python 侧以**最大化删旧代码**为主（删 `meta:plan` 凭据链、旧 `PLAN.yaml` 过渡/校验/特判、旧 `ExitPlanMode`/`update_plan` 执行体与旧 `runner_finalization` 负载），仅保留系统提示词引导更新、`what-if` 最薄文件提交与历史只读兼容。
- **I-NO-SHADOW-LLM**：彻底删除 `meta:plan` 影子 LLM、后台 `planReviewer` 协程与 `PlanMutex` 文件锁，严禁为「防智能体忘打勾」引入额外 LLM 调用、工具结果改写或硬阻断状态机（首期省略步数软提醒，仅靠极轻 `plan_mark` + `session:plan` Context 自然维持）。
- **I-NO-NEW-TABLE**：不新建 SQL 表、不做 Alembic 迁移、不加环境变量；Plan 状态直接以 `plan_update` 写入会话 JSONL，由 `HistoryReducer` 投影。
- **I-FIXED-SYSTEM-PROMPT**：单次 run 内 `SystemPrompt` 保持固定，当前活跃 Plan 摘要通过 `ContextProjector`（稳定 source ID `session:plan`，`form="diff"`）在有效分支上增量注入与压缩重投。
- **I-STREAM-HISTORY & I-SDK-COMPAT**：严格按 `event_format`（`log` vs beta.4 `raw`）分轨投影，禁止新增 SDK 版本号校验，绝不同时向新 SDK 发原生图与兼容镜像；保留 `public-api.md` 既有导出与 `GET /api/version` 免鉴权；保留旧 `PLAN.yaml`/`plan_status`/`update_plan` 历史只读兼容与 `start_transition` 的 `what-if` 准入职责。
- **I-FIRST-SCREEN**：规划图组件按需懒加载，检查 barrel、桌面/移动 ChatPanel、扩展和嵌入入口的静态递归依赖与冷启动切换，严守首屏门禁。

```mermaid
flowchart TB
  subgraph Tools["主智能体 2 个极轻工具 (Runner Owner 串行读改写 · 零影子 LLM)"]
    T1["plan_set(title, nodes, replace?)<br/>规划期画图/改图 · 执行期按新任务开启新 plan_id"]
    T2["plan_mark(plan_id, updates)<br/>~20 token 轻量打勾 · 与业务工具并行提交"]
  end

  subgraph Persist["唯一规范持久记录：分支 JSONL 中的 plan_update"]
    E1["plan_update (完整规范 PlanDocument 快照)<br/>随分支/rewind/导入导出/共享脱敏演化"]
    E2["ContextProjector (session:plan · form=diff)<br/>首次调模型前 / 图变更后 / 压缩切点后从有效分支重算"]
  end

  subgraph Link["#4673 子智能体精确装饰 (按 execution_id/request_id 归属)"]
    S1["节点 agent='/root/财务口径核对' + execution_id<br/>仅绑定执行活跃且节点未终结时亮灯 · 点击授权只读看全文"]
  end

  subgraph UI["共享 SDK/React 自适应视图 (Web / 扩展 / 嵌入)"]
    U1["纯线性且 <=4 步非规划任务<br/>→ 底部轻量进度条 (可展开大图)"]
    U2["规划草稿 / 阶段 / 并行 / 绑定 agent / >=5 步<br/>→ 酷炫动画流程图 (按 plan_id + node.id 增量动效)"]
  end

  T1 --> E1
  T2 --> E1
  E1 --> E2
  E1 --> UI
  S1 -. "独立实时装饰 (非状态事实源)" .-> U2
```

---

## 1. 数据模型、工具契约与分支串行读改写

### 1.1 持久文档 vs 工具入参（严格分离）
```ts
type PlanLeafStatus = "pending" | "running" | "done" | "failed" | "skipped"
type PlanPhase = "draft" | "executing" | "completed"

interface PlanAgentRef {
  agent: string            // #4673 规范路径全名（如 "/root/财务口径核对"），在父会话内解析
  execution_id?: string    // 可选：绑定本次具体执行 ID
  request_id?: string      // 可选：未准入前绑定请求收据 ID
}

// 持久写入 plan_update 的规范节点（所有叶子 status 必填、已归一化）
interface PlanNode {
  id: string               // 稳定语义短 ID（^[a-zA-Z0-9_-]{1,64}$）
  label: string            // 业务语言短标题
  parent_id?: string       // 可选：父阶段节点 ID（最多 2 层：阶段 -> 叶子）
  depends_on?: string[]    // 可选：前置依赖节点 ID（仅表达拓扑与就绪提示，不自动置 running）
  agent_ref?: PlanAgentRef // 可选：关联 #4673 子智能体与具体执行身份
  status?: PlanLeafStatus  // 仅叶子节点持久化 status；父阶段节点不直接存写 status，由子节点统一派生
  note?: string            // 可选：一句话进展/结论/卡点（限长 <= 200 字符）
}

interface PlanDocument {
  plan_id: string          // 每次开启新任务时生成的唯一 ID
  title: string
  phase: PlanPhase         // draft 仅存在于规划确认前；completed 仅表示全部叶子达终态（完成与成功分离）
  nodes: PlanNode[]
  revision: number         // 在同一分支、同一 plan_id 下单调递增；分支回退以当前分支最新快照为准
}
```
- **工具入参（`PlanNodeInput`）**：`plan_set` 入参中 `status` 可省略（规划期默认 `pending`；同任务编辑时未传 `status` 继承同 `id` 旧叶子状态；若同 `id` 发生父/叶角色转换则丢弃旧状态重算）。
- **父阶段纯派生与 `completed` 规则**：
  - 禁止 `plan_mark` 直接修改拥有子节点的父阶段 `status`（报错引导改具体叶子节点）；
  - 父阶段展示态按固定优先级派生：任一子节点 `running` → `running`；否则任一 `failed` → `failed`；否则全 `skipped` → `skipped`；否则全终态且含 `done` → `done`；否则 `pending`；
  - 当所有叶子节点均进入终态（`done` / `skipped` / `failed`）时，自动将 `phase` 设为 `"completed"`（`completed` 与「全部成功」分离，允许含 `failed`/`skipped` 终态）。

### 1.2 两个内置工具与分支串行读改写
1. **`plan_set(title, nodes, replace?: boolean)`**：
   - **明确区分「新建图 vs 编辑当前图」与「未批准草稿隔离」**：
     - 当当前有效分支无活跃计划、上一计划已 `phase == "completed"`、显式传 `replace: true`（用户中途换新任务）、**或在 `mode == "executing"` 下当前最新图仅为未批准草稿（`phase == "draft"`）**时，一律生成**全新 `plan_id`**，`revision = 1`，**绝不复用草稿 `plan_id` 把未批准草稿隐式转成执行，也绝不继承前一任务的节点状态**；
     - 仅在同阶段同任务编辑（`planning` 编辑 `draft`，或 `executing` 编辑已在 `executing` 的图且 `replace` 非 `true`）时，才沿用当前 `plan_id`、`revision + 1`，对同 `id` 未改角色的叶子节点保留已有 `status`（除非本次显式传入新 `status`）。
   - **可实施校验口径**：`nodes` 数量 `1..40`；`id` 匹配 `^[a-zA-Z0-9_-]{1,64}$` 且全图唯一；`parent_id` 存在且嵌套深度 `<= 2`（不允许 3 层嵌套）；`depends_on` 仅引用已存在节点、不含自环与跨父子包含环、全图拓扑无环；任意引用不存在或成环直接返回清晰错误，**不强制填 `skill`/`done_when`，不把语义 `id` 重写为数字**。
   - **模式语义**：`mode == "planning"` 下固定产出 `phase = "draft"`（所有叶子归一化为 `pending`）；`mode == "executing"` 下产出 `phase = "executing"`（若本次全叶子已终态则 `"completed"`）。
2. **`plan_mark(plan_id: string, updates: Array<{ id, status?, note?, agent_ref?, expected_execution_id?, expected_request_id? }>)`**：
   - 仅在 `mode == "executing"` 可用（`planning` 下拒绝）；且**拒绝修改 `phase == "draft"` 或已 `phase == "completed"` 的计划**（草稿只有经显式批准才能进入执行）；
   - **`plan_id` 为必填**：传入与当前有效分支活跃执行图不匹配的 `plan_id` 直接拒绝，防止串改旧图；单次批量更新具备原子成功/失败语义（任一目标节点不存在或指向父阶段则整批拒绝并返回明确错误）；
   - **区分「绑定/改绑执行」与「校验执行身份落终态」**：
     - 传入 `agent_ref` 时按 `#4673` 返回的明确 `execution_request_id`/`queued_request_id` 与确认后的 `execution_id` 更新节点绑定（**绝不按同名子会话的"最新一次执行"自动补全**）；
     - 响应子智能体完成通知落终态时携带 `expected_execution_id` 或 `expected_request_id`，runner 在同一次串行读改写中校验该期望身份仍与当前节点绑定一致（若节点已改绑到新执行 B，晚到通知 A 的误标被拒绝，不覆盖 B 的状态与 `note`）；普通无子智能体绑定的节点可正常标记；
   - 支持多叶子节点同时 `running`（配合 `#4673` 并行子智能体）。
3. **解决并行工具调用竞态（`loop/run_tools.go:35-99`）**：
   - 业务工具（`Bash`/`WebSearch`/`Read` 等）继续并发在 goroutine 执行；
   - **所有 `plan_set` / `plan_mark` 的读取、校验与 `plan_update` 落盘，由既有 runner owner 按模型返回的工具调用顺序串行执行**（每次从当前有效分支读取最新快照并原子推进 `revision`），消除两个并行调用同时基于 `revision N` 写出互相覆盖的 `N+1`；同一批模型响应里先 `plan_set` 再 `plan_mark` 按调用序自然生效。

---

## 2. 模式切换、只读允许名单、确认门禁与 `what-if` 保留

### 2.1 规划模式唯一只读白名单（Go + Python + Hooks 统一冻结模式语义）
不再使用模糊的「禁止写文件」描述，而是按冻结 `RunSpec.Mode == "planning"` 在 **Python 准备侧（`internal_runner.py:341` / `host/sessions/modes/`）**、**Go 工具派发侧（`ba/internal/runner/tools/dispatch.go:154-254`）** 与 **Go 独立子派发（`ba/internal/runner/loop/run_tools.go:84-98`）** 执行同一份明确白名单：

- **允许的工具白名单**：`Read`、`Ls`、`Grep`、`ReadSkill`、`AskUserQuestion`、`plan_set`；若开放 `WebSearch` / `WebFetch`，仅限只读查询与页面读取，禁止触发浏览器写动作或任意方法调用；若开放 `lazy_tool_search`，仅暴露经明确标记为只读的白名单工具，且 `lazy_tool_run` 在执行处二次按白名单校验。
- **显式拒绝（schema 隐藏 + 执行处硬拦截）**：`Bash`、`BgBash`、`Write`、`Edit`（**删除旧 `PLAN.yaml` 写入例外**）、`plan_mark`、`fork` / `#4673` `spawn_agent` / `send_message` / `interrupt_agent`、`workflow:run`、`code:run`、未经验证为只读的直达 MCP 与平台执行入口。
- **钩子与在途后台执行边界**：规划 run 禁止触发会执行 shell 或写文件的工具钩子（`dispatch.go:110-130`、`run_admitted.go:470-499`）；用户之前主动启动的后台任务可继续运行，但规划 run 绝不新发起、不触发写钩子、不唤醒写操作。
- **其他应用入口同步**：同步检查并平移 `apps/orgnizational-agent/server/{workbench-agents.ts:98,builder.ts:255,workbench-chat.ts:123}` 中按名禁用 `ExitPlanMode`/`update_plan` 的约束到新工具名（若前置交付后仍存在）。

### 2.2 显式用户批准边界与保留 `what-if` 准入职责
1. **谁可以批准哪个草稿（独立于普通分支选择、必须走新根 run 准入）**：
   - 客户端开关（Web `PlanningToggle.tsx:17` → `session-store.ts:57-71`、扩展 `chat-surface.tsx:95-107`）仅维护下一条输入的 `mode_override`；
   - **批准草稿定义为拥有会话控制权用户的显式动作**：通过共享 Plan UI「确认并开始执行」按钮 / 共享 SDK 显式批准 API 进入既有持久队列，携带独立的 `approve_plan: { plan_id, revision, expected_branch_tip }` + `mode_override: "executing"` 与稳定 `client_request_id`；
   - **严格隔离与准入语义**：
     - 批准请求**必须走新根 run 准入**（若会话正在运行中，排队等待本轮结束再准入，**绝不作为 ordinary steer 或 Answer 消费**）；
     - `approve_plan.expected_branch_tip` 仅作持锁校验字段，**绝不复用为 `ChatInput.BranchTip` 去改变选中分支**；若同一请求同时携带 `what-if` 或普通 `branch_tip` 直接拒绝；
     - **禁止纯自然语言自动解锁**：严禁凭模型自报、助手消息文本、关键词正则或子智能体 steer 解除规划门禁（用户在 planning 态只发文字「按这个开始执行」时，模型不解锁执行工具，仅回复引导点击「确认并开始执行」按钮）；
   - **持锁准入原子提交与恢复（`run_prepare.go:268`）**：
     - 持锁读取实际当前活跃分支 tip，校验 `actual_branch_tip == expected_branch_tip` 且该分支最新图仍为 `phase == "draft"` 且 `(plan_id, revision)` 匹配；在既有 writer 的批写中将 `mode_change(executing)` + `plan_update(phase="executing")` 与已消费 `client_request_id` 原子关联落盘；
     - **批准校验失败时明确报错退回，绝不降级成普通 `executing` 消息继续执行**；
   - **边界场景确定行为**：
     - 普通关掉规划开关再发普通消息（未点确认按钮）：直接按 `executing` 走普通执行；旧草稿保持未批准（执行期 `plan_mark` 不可改、`plan_set` 自动新建独立 `plan_id`、`session:plan` 不将其当作在办执行任务）；
     - 无草稿时点确认 / 排队期间草稿已被改写或发生 rewind 导致失配：明确报错「计划已更新，请重新确认」，绝不悄悄执行旧版；
     - **区分网络重试 vs 两次点击**：同 `client_request_id` 的网络重试或崩溃恢复通过日志已消费请求记录识别同请求已提交、幂等恢复执行；两次独立点击生成不同 `client_request_id` 时，第二条见草稿已转态直接拒绝。
2. **保留 `start_transition.go` 的 `what-if` 准入职责**：
   - `ba/internal/runner/loop/start_transition.go:18-31,62-105`、`internal_runner.py:720-741` 与 `runner_start_transition.py:57-72` 仍承担 `what-if` 分支校验、`mark_deprecated`、新 branch tip 传递与步骤目录文件提交；
   - **本期只删除其中读取/提交 `PLAN.yaml` 的逻辑，完整保留 `what-if` 准入与文件提交通路**（且新增不改模式的 `what-if` 准入回归验收）。
3. **`sessions.plan_summary` 与 `planning_summary` 兼容**：
   - 保留 `sessions.plan_summary` SQL 列（`runner_finalization.go:58-72`, `session_handlers.go:553`）与历史 `planning_summary` 折叠读取；仅在**批准确认、计划新建/完结、run 终态（`runner_finalization`）或 rewind 切分支**时将当前有效分支的简洁摘要同步投影至 `sessions.plan_summary`（不在每次轻量 `plan_mark` 触发跨层 SQL 写），保持旧 API 兼容而不把 SQL 摘要当成模式或图结构事实源。

### 2.3 与 `#4673` 命名子智能体的精确归属联动
- `PlanNode.agent_ref` 的 `agent: "/root/<name>"` 仅作规范路径引用（按当前父会话内解析），**绝不只按名字拿该子智能体最新一次状态往节点上硬贴**：
  - 实时装饰必须校验 `#4673` 已持久化的 `(child_session_id, execution_id / request_id)` 归属；
  - 若 `request_id` 已绑定但尚未被 runner 消费，仅显示「已绑定」而非「运行中」；确认执行开始后才叠加「运行中」呼吸流光；
  - 凡图已 `phase == "completed"`、该节点已达终态、用户正在看历史回合卡片、不同 `execution_id` 或越权范围，**一律不叠加当前实时运行态装饰**（防止同名子智能体续跑把旧图或终态节点重新点灯）；
  - 节点最终 `status` 与 `note` 永远只认 `plan_update` 持久记录；子智能体结束发回 `steer message` 后，主智能体从持久通知定位对应执行，再调用带目标 `plan_id` 的 `plan_mark` 完成打勾；点击节点下钻严格经 `#4673` 已授权子会话只读历史接口。

---

## 3. 分支演化、压缩重投、导入导出与投影兼容

### 3.1 活跃图严格随分支恢复，压缩同源重投
- **分支与 Rewind 一致性**：将 `plan_update` 接入 Go（`sessions/branch.go:3-14`, `history.go:49-69`）与 Python（`sessions.py:2266-2284`）的分支选择、rewind 与历史裁剪规则：当前活跃图**严格取当前有效分支可见根记录中的最后一条 `plan_update`**（不按追加时间最新、不按最后加载页、不按最大 revision）；
  - Rewind 到分支 A、分叉出 B、切回 A、或回退到首张图之前时，服务端与客户端均精确回退 `revision` 或清空活跃图；
  - 会话详情/初始加载提供当前有效分支活跃图快照语义（历史分页 `/turns` 仅负责历史卡片，避免只加载最近一页时丢失早先回合建的活跃图）。
- **`session:plan` Context 重投**：在首次模型调用前、图变更后的下一次模型请求前、以及压缩切点后，从当前有效分支持久 `plan_update` 重算 `session:plan` atom，经既有 `ContextProjector`（`run_admitted.go:217-232`）与 compaction baselines（`compaction.go:490-512`）去重、清空与重投；已 `phase == "completed"` 的旧图及时撤销不重新注入，**在 `mode == "executing"` 下未批准的 `phase == "draft"` 旧草稿亦不作为在办执行任务注入**，全 run 保持 `SystemPrompt` 固定。
- **导入导出与分享脱敏**：
  - `_session_import_export.py:262-312,752-781` 随根 JSONL 容器往返 `plan_update`，验证导入后 `parent_id` 链与子会话引用映射完整；
  - 分享查看（`history_handlers.go:85,720`）严守现有授权与脱敏规则，节点 `note`、子智能体引用与只读链接不得绕过分享边界；
  - 对历史上**仅存工作区磁盘 `PLAN.yaml`、无历史可重建记录**的旧会话，不恢复活动工作区的常驻 YAML 读取，界面明确提示「旧版工作区计划无历史快照」。

### 3.2 新 SDK、beta.4 `raw`（含无 Socket REST 刷新）与两套旧历史的投影契约
1. **Socket 实时流选择（按既有 `event_format`）**：
   - `event_format=log`（新 SDK）：Go `HistoryReducer` 将 `plan_update` 投影为标准新块及当前会话活跃图快照，绝不同时发送旧兼容镜像；
   - `event_format=raw`（beta.4 SDK，`ba/internal/socketiogateway/runner_output.go`）：在响应边界将 `plan_update` 降级映射为旧 `plan_status` 树/状态形状，明确 DAG 并行边与子智能体下钻仅在新渲染器可用。
2. **HTTP REST 历史读取的显式能力选择（独立于 Socket、零版本校验）**：
   - `ba/internal/server/history_handlers.go:1160-1217` 的 `GET /api/sessions/{id}/turns`（及 `/api/share/{token}?format=turns`）在**未传显式格式参数时默认返回已知旧兼容块形状**（将新 `plan_update` 在响应边界降级为旧 `plan_status` 块），确保未建立 Socket 订阅的旧 beta.4 HTTP 刷新零退化；
   - 新构建 SDK 在 HTTP 历史请求显式附带能力参数（如 `?plan_format=graph`）获取原生 `plan_update` 块；同一响应里每条记录仅输出一种形状，且完全复用现有投影与分页游标语义。
3. **两套旧历史只读兼容 + `public-api.md` 零破坏**：
   - 同时保留旧 `PLAN.yaml`/`plan_status`/`ExitPlanMode`（`parse-plan-messages.ts:180,300-309`, `PlanSummaryCard.tsx:37`）与旧 `update_plan`（`CurrentPlanPanel.tsx:19-89`, `PlanUpdateBlock.tsx:107`）两套历史只读渲染路径；
   - 对升级前仍停在旧 `ExitPlanMode` 待确认暂停态的存量会话：通过普通 `mode_override="executing"` 新用户输入（或旧卡片上的继续按钮发送执行消息）进入新根 run 时显式解除旧规划暂停，保持 `AskUserQuestion` 独立回答路径完全不受影响；
   - 完整保留 `agent-react/public-api.md:127,318-333`（`planUpdate`、`PlanUpdateData`、`PlanStepStatus`）与 `agent-client/public-api.md:1994,2033,2190` 既有公开类型，新 `PlanDocument` 契约作为可选增量导出。

---

## 4. 前端共享自适应渲染与动效契约

遵循 `CLAUDE.md`「先做进共享 SDK/React，内置 Web / 扩展 / 嵌入宿主共用」：

1. **唯一共享渲染形态判定函数（置于 `@blade-hq/agent-react`）**：
   ```ts
   function selectPlanPresentation(plan: PlanDocument): "compact-bar" | "graph" {
     if (plan.phase === "draft") return "graph"
     const hasHierarchy = plan.nodes.some(n => Boolean(n.parent_id))
     const hasAgent = plan.nodes.some(n => Boolean(n.agent_ref))
     const hasBranching = hasRealBranching(plan.nodes) // 存在入度>1、出度>1 或多起点的真实并行分支
     if (hasHierarchy || hasAgent || hasBranching) return "graph"
     return plan.nodes.length <= 4 ? "compact-bar" : "graph"
   }
   ```
   - `compact-bar`：聊天底部轻量进度条（一键可展开大图，无确认按钮）；
   - `graph`：酷炫动画流程图（共享组件自带展开与「确认并开始执行」入口；内置 Web 接入右侧 `PlanPanel` 并支持放大，浏览器扩展与嵌入式 `<blade-chat>` 在无右侧栏时仍可通过共享抽屉/卡片完整看图、确认与交互）。
2. **动效与稳定挂载**：
   - 以 `plan_id` 和 `node.id` 作为 React key 与动画追踪锚点（取代现有 `PlanTree.tsx:28-35` 按标签指纹重挂载），实现改图平滑位移/节点入场、点火激活、运行中呼吸流光、`plan_mark(done)` 对勾描边动画；
   - 历史初次加载**不重播**已完成动画；就绪节点提示不冒充 `running`；纯 CSS/SVG 实现，尊重 `prefers-reduced-motion`，重画布按需 `React.lazy` 懒加载。
3. **保留非规划复用组件**：收口 `PlanVisualization.tsx` 时，完整保留 `SkillCreatorPanel`、`SolutionGeneratePanel` 与 `/plan-dev` 仍在使用的技能发现/分析/导出视图，不误删复用模块。

---

## 5. 删除清单、保留边界与单 PR 实施切片

### 5.1 精准删除与保留清单（Go 全量承接 · Python 最大化做减法）
- **Go 侧（全量承接新 Plan 引擎 + 清理旧影子 LLM）**：
  - **新增全在 Go**：`plan_set` / `plan_mark` 工具 Schema 注入与串行执行、规划模式冻结白名单裁决（`dispatch.go`/`run_tools.go`/hooks）、显式批准准入（`run_prepare.go`）、`session:plan` Context 直接从有效分支持久图生成（零 Python 回调）、`sessions.plan_summary` 直接在 Go 更新（批准/建图/终态/rewind）、`log` + beta.4 `raw` + HTTP `?plan_format=graph` 投影；
  - **删除**：`ba/internal/runner/plan/progress.go`（`meta:plan` 与 `plan_status` 写入）、`loop/run_review.go`、`loop/loop.go:116` `PlanMutex`、`tools/plan_yaml.go`、`tools/dispatch.go` 中 `PLAN.yaml` 路径特判、`serverapi/plan_model.go` 与 `RunSpec`/credential 专用 plan 模型字段、`consumer/finalization.go` 旧 `plan_status` 负载；
  - **保留**：`start_transition.go` 的 `what-if` 职责、`sessions.plan_summary` 读取兼容、历史 `plan_status` 只读投影与 `runner_output.go` beta.4 兼容映射。
- **Python 侧（只做减法与极薄提示词对齐，不写任何新 Plan 业务逻辑）**：
  - **大幅删除**：
    - `internal_runner.py:382-423,940-952`、`host/engine.py:142,427`、`host/_engine_model_config.py:290-305`、`orchestrator/runtime_services.py:125` 全部 `meta:plan` 专用模型/凭据生成字段（保留共享 fast/个人模型配置）；
    - `orchestrator/start_transition.py` 与 `runner_start_transition.py` 中读取 `PLAN.yaml`、生成 `plan_status`/`planning_summary`/`mode_change` 的过渡代码（仅留 `what-if` 必需的最薄目录提交）；
    - `_engine_helpers.py:804-849` 旧显式规划过渡辅助、`runner_finalization.py:169` 旧 `plan_status` 负载处理、`host/tool_host/builtin.py` 旧 `ExitPlanMode`/`update_plan` 执行体、`host/tool_host/_plan_skill_validators.py` 中 `PLAN.yaml` 校验分支、`file_ops.py` 的 `PLAN.yaml` 写入/编辑特判、`host/sessions/modes/planning.py` 的旧 `PLAN.yaml` 例外；
  - **仅保留**：`SKILL.md` 20,000 字符校验、`AskUserQuestion`、`what-if` 最薄通路、`workflow:run`、历史 `planning_summary` 折叠与旧只读回放所需薄路径，以及在 `host/orchestrator/prompt.py` / `prompt_contribution.py` 更新简洁的 `plan_set`/`plan_mark` 引导文案；同步更新 `python_routes.json` 与 OpenAPI。

### 5.2 单 PR 3 个正交切片
1. **切片 1 — Go 全量实现统一 Plan 引擎 + 删影子 LLM**：在 `ba/` 独立完成 `PlanDocument` / `plan_update`、`plan_set` / `plan_mark`（含 Go 侧工具 Schema 注入与 runner owner 串行读改写）、规划只读白名单（含 `dispatch.go`/`run_tools.go`/hooks）、显式 `(plan_id, revision, expected_branch_tip)` 批准提交、保留 `what-if` 职责、`session:plan` 分支重算与压缩重投、`sessions.plan_summary` Go 直写、删 `meta:plan` & `PLAN.yaml`、Go 投影（`log` + beta.4 `raw` + HTTP `?plan_format=graph`）。
2. **切片 2 — Python 大减法清理与极薄提示词对齐**：零新增 Python 业务逻辑——整片删除 `meta:plan` 凭据链、`PLAN.yaml` 过渡/校验/特判、旧 `ExitPlanMode`/`update_plan` 执行与旧 `runner_finalization` 负载，更新提示词引导，平移 `orgnizational-agent` 禁用列表，同步 `python_routes.json` 与 OpenAPI。
3. **切片 3 — 共享 SDK/React 自适应 Plan UI 与动效（含 Web / 扩展 / 嵌入）**：`@blade-hq/agent-client` 增量类型与分支活跃图快照（`gen:types`）、`@blade-hq/agent-react` 自适应判定 + 轻量条 + 懒加载酷炫流程图（`#4673` 精确执行装饰 + 两套旧历史只读渲染）、`apps/web` 收口（保 `SkillCreatorPanel`/`SolutionGeneratePanel`/`/plan-dev`）及扩展/嵌入/首屏验证。

---

## 6. 组合验收矩阵

1. **批准与白名单安全**：开规划模式验证白名单允许只读 + `plan_set`，直接/间接派发 `Bash`/`BgBash`/`Write`/`Edit`/`spawn_agent`/`workflow`/`code`/写 MCP/写钩子全部硬拒绝；纯文字「开始执行」不解锁；点按钮按 `(plan_id, revision, expected_branch_tip)` 走新根 run 准入原子切换，覆盖「普通退出 → 普通复杂任务 → 旧草稿未被隐式执行」、「运行中点击批准（排队不走 steer）」、「同 ID 重试与两个不同 ID 重复点击」、「持久提交后崩溃恢复」、「无草稿/改图/rewind 失配拒不降级成普通 executing」以及「带 `what-if` 不改模式的准入回归」。
2. **分支、并发、压缩与导入导出**：同轮并行调多个 `plan_mark` / `plan_set` 无 revision 丢写；`replace: true` 换新任务不继承旧状态；父阶段纯派生与终态判定；rewind 到 A → 分叉 B → 切回 A → 回到首图前，活跃图与 `sessions.plan_summary` 精确回退/清空；压缩切点后 `session:plan` 正常重投且已完成图/未批准草稿不误投；导出再导入保持结构与引用；共享链接严守脱敏与授权。
3. **`#4673` 子智能体精确联动**：绑定 `/root/<name>` 确认执行开始后才亮灯，点击授权只读下钻；同名子智能体从执行 A 改绑执行 B 时，A 完成通知晚到携带旧身份被 `plan_mark` 拒绝，刷新后 B 的持久状态与 `note` 完好；历史卡片查看不给终态/旧图节点误点灯。
4. **多通道与多宿主**：`log` 首订/续传/断线跨分支/REST 分页不重复显示、**无 Socket 订阅的真实 beta.4 HTTP `/turns` 刷新降级**与 `raw` 实时投影、两套旧历史（`PLAN.yaml` 与 `update_plan`）只读打开及旧 `ExitPlanMode` 待确认会话经普通执行消息解除旧暂停（不影响 `AskUserQuestion`）；Web、扩展、嵌入式宿主（含无右侧栏场景）完整看图/确认/交互；生产构建检查 barrel/桌面/移动/扩展/嵌入静态递归依赖与冷启动/冷缓存展开，确认首屏门禁与 `GET /api/version` 通过。
