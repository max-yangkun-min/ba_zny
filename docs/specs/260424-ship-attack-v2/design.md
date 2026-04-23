# 设计文档 — ship-attack v2

本设计文档对应 `requirements.md` 中 6 个需求，基于 v1（`260420-optimize-ship-attack/`）已有实现增量改造。并行相关内容整体拆到 `260424-ship-attack-parallel/`，本设计不处理。

## 1. Context / 现状说明

在展开设计之前，先把当前实现的关键事实固化下来（这些事实直接影响设计取舍）：

### 1.1 阶段 / 步骤 / 运行态的三条线

- **阶段（Stage）**：**只来自 skill frontmatter 的静态声明**，在 session 创建时被快照到 `workspace/<session>/.blade/primary-skill.json`（由 `host/_engine_primary_skill.py::build_primary_skill_snapshot` 生成）。后端**不**发送任何运行态 stage 事件。
- **步骤骨架（Step 骨架）**：同样来自 frontmatter 的 `stages[].steps[].n/label`，固化在快照里。前端通过 `GET /api/sessions/:id` 读取 `primary_skill_snapshot.stages` 字段（`server/routes/sessions.py::get_session`）。
- **运行态（Task 数组）**：来自 **PLAN.yaml** 的 `steps[]` 树，经 `host/orchestrator/tasks.py::plan_data_to_tasks()` 做 DFS 扁平化，形成 `Task[]`。每个 Task 有 `id / goal / number / status` 等字段，`number` 形如 `"1"` / `"1.1"` / `"2"`。推动更新的是 `PlanProgressTracker`（`host/orchestrator/plan_progress.py`），它在每个 turn 结束后用独立 LLM 调用判断哪些 step 的 status 要变化，写回 PLAN.yaml，再通过 `task:updated` WebSocket 事件推给前端。

### 1.2 前端合成路径（现状）

`web/apps/web/src/components/ship-attack/hooks/use-step-manifest-view.ts` 做"骨架 + 运行态"合成：

- 以 frontmatter 的 `stages[].steps[]` 顺序为主干（frontmatter 说这个 skill 有 1..9 九个步骤，主干就是这九条）。
- 按 `n` 到 `task.number` 的顶级前缀做映射：Task 数组里有 `number="1"` 或 `"1.x"` 的 → stepNumber=1 的运行态存在。
- 存在运行态时，用运行态的 status；不存在时渲染为 pending 占位。

`web/apps/web/src/components/ship-attack/stage-bar/use-stage-groups.ts::useStageGroups()` 按 frontmatter 的 `stages[]` 把合成后的 StepInfo 数组再分组到阶段徽章下，然后 `StageStepBar.tsx` 渲染"上行阶段徽章 + 下行步骤 pill"两行。

### 1.3 现有 session 元数据与成果表

- Session 索引存在 `workspace/.sessions.db`（SQLite），由 `host/sessions/index.py::SessionIndex` 维护；字段有 `session_id / user_id / intent / status / created_at / updated_at / template_id` 等。
- 成果表（`ResultList`）走 REST `/api/sessions` 拉列表，目前会按"当前 skill"过滤（依赖 URL `?skill=xxx`）。
- Session 时间在 `left/ResultListItem.tsx` 里用 `formatTime` 渲染为 `HH:mm`。

### 1.4 现有 URL 绑定

`ship-attack` 路由当前通过 `?skill=<skill_id>` 区分不同 skill 页面：`ParallelLaunchButton.tsx:47-62` 会读取该查询参数；进入 `/ship-attack?skill=xxx` 时，前端假设"这个页面只展示该 skill 的 session"。

### 1.5 现有引用能力

- `quote/QuoteButton.tsx` + `quote/quote-store.ts` 维护"引用 chip 草稿"。
- 当前实现里，引用按钮挂在 `center/StageCard.tsx` 的卡片头部，payload 是该步骤的 `content_snapshot`（整卡内容）。
- `StageCard` 的数据来源是合成后的 StepInfo（含 `stepNumber / stepTitle / status / files`）+ 步骤产出目录里的 `summary.md`（通过 `center/useStepCard` 等 hook 异步读取）。

### 1.6 并行拟制现状（本 spec 完全不动）

`ParallelLaunchButton.tsx` 依然存在并保留；需求 5.8 / 需求 6 明确声明这部分归 `260424-ship-attack-parallel/`。

## 2. 架构概览

本 v2 的改动横跨 server、web/core、web/apps/web/components/ship-attack 三层，但都是**前端为主 + 少量后端字段扩展**，不改造 PLAN.yaml / PlanProgressTracker / task 事件。

```mermaid
flowchart LR
  subgraph Backend
    FM[skill frontmatter<br/>stages + steps] -->|session 创建时快照| PSS[.blade/primary-skill.json]
    PY[PLAN.yaml] -->|PlanProgressTracker 更新| PDT[plan_data_to_tasks]
    PDT -->|task:updated| SIO[Socket.IO bridge]
    PSS -->|GET /api/sessions/:id| API[REST]
    IDX[SessionIndex<br/>+ bound_skill_id 新字段] -->|GET /api/sessions| API
  end

  subgraph Frontend
    API --> Store[useShipAttackStore<br/>+ 阶段展开 state<br/>+ bound_skill_id]
    SIO --> TaskStore[useTaskStore]
    TaskStore --> Derive[useStepManifestView<br/>改为只渲染 Task 数组出现过的 step]
    PSS --> Derive
    Derive --> Bar[StageStepBar<br/>默认收起 + 点击下拉]
    Derive --> Card[StageCard<br/>引用改为结论 + 每文件独立]
  end
```

## 3. 需求 1 设计 — 阶段栏点击下拉展开步骤

### 3.1 状态

阶段的"展开/收起"是纯 UI 状态，不持久化、不跟随 session 切换保留。

新增在 `useShipAttackStore`：

```ts
type ShipAttackState = {
  // 既有字段...
  expandedStageId: string | null   // 当前展开的阶段 id；null 表示全部收起
  setExpandedStageId: (id: string | null) => void
  toggleStage: (id: string) => void
}
```

`toggleStage(id)`：当前展开的是 id → 置 null；否则置 id（保证"单开单收"）。

切换 session 的 store reset 路径（目前 `store.tsx:64-73` 已有一段清空 selectedStepIndex 的逻辑）同步加一行 `expandedStageId = null`——满足验收 5。

### 3.2 渲染

`StageStepBar.tsx` 当前同屏渲染"阶段行 + 步骤行"。改造：

- 只渲染"阶段行"，每个阶段徽章 `<button onClick={() => toggleStage(stage.id)}>`。
- 被选中展开的阶段徽章**正下方**插入一个 `<StageStepsDropdown>`（新组件），内容就是原本的步骤 pill 行（每阶段只含属于它的步骤）。
- 其他阶段的下拉不渲染——保证"正下方"位置对齐。

布局上，`StageStepBar` 容器从"两行 flex 列"改为"一行 flex 列 + 可选下拉 row"。下拉用 `max-height` transition 做淡入淡出。

### 3.3 全屏视图同步

`fullscreen/FullscreenStageCard.tsx` 或全屏里调用阶段栏的地方直接复用同一个 `StageStepBar` 组件与 store 状态即可——验收 6 天然满足。

### 3.4 单级回退

验收 7：`useStageGroups()` 当前在 `snapshot?.stages` 为空时返回 null，`StageStepBar` 返回 null，上层 `CenterPanel` 已有 fallback 到 `HorizontalStepBar`。这条链路保留不变，需求 2 改造不影响此 fallback。

## 4. 需求 2 设计 — 中间栏只渲染 Task 数组实际涉及的步骤

### 4.1 关键改动：`useStepManifestView` 收敛

现状（`use-step-manifest-view.ts:18-56`）：

```ts
return manifest.map(({ n, label }) => {
  const existing = runtimeByNumber.get(n)
  if (existing) return { ...existing, stepTitle: ... }
  return { stepNumber: n, stepTitle: label, status: "pending", files: [] }  // ← 这条是占位
})
```

改为：

```ts
return manifest
  .filter(({ n }) => runtimeByNumber.has(n))
  .map(({ n, label }) => {
    const existing = runtimeByNumber.get(n)!
    return {
      ...existing,
      stepTitle: existing.stepTitle?.trim() ? existing.stepTitle : label,
    }
  })
```

结果：frontmatter 仍提供标题/顺序/分组身份，但只有 Task 数组里实际出现过的步骤会被渲染。满足验收 1 / 2。

### 4.2 阶段徽章与聚合状态

现状（`use-stage-groups.ts:25-54`）：

```ts
const stepsInStage = stage.steps
  .map(({ n }) => stepByNumber.get(n))
  .filter((s): s is StepInfo => s != null)
```

4.1 改动后，`stepByNumber` 里天然只含已出现的步骤——这里无需代码改动，聚合自动变成"只聚合已出现的步骤"。

验收 3 的"阶段徽章按 frontmatter `stages[]` 渲染、不随运行态增删" → 现状 `useStageGroups` 已经就是"阶段来自 snapshot、不因 steps 缺失而跳过阶段"，只需在 stepsInStage 为空时聚合 `pending`（验收 4）：

```ts
function aggregateStatus(steps: StepInfo[]): TaskGroupStatus {
  if (steps.length === 0) return "pending"   // 验收 4
  if (steps.some((s) => s.status === "failed")) return "failed"
  // ... 其余逻辑不变
}
```

当前 `aggregateStatus` 就有 `steps.length === 0` 返回 pending 的分支，验收 4 现状即满足。

### 4.3 顺序

顶级 stepNumber 升序、step.n 对齐 frontmatter（验收 6）：现状 `manifest.flatMap(...).sort((a,b) => a.n - b.n)` 已经是按 n 升序；`filter` 保留该顺序。

### 4.4 实时更新 & 去重

Task 数组每次从 `task:updated` 完整替换（`useTaskStore.setTasks()`）——本身不存在"追加合并"的问题，整个数组替换 + useMemo 重算即可。验收 5 的"不得新增重复 pill"在 useMemo 输出上天然成立（同一 stepNumber 最多一条）。

### 4.5 流式/历史一致性

- **流式**：首次拿 `primary_skill_snapshot`（HTTP），之后 `task:updated` 推送新 Task 数组。
- **历史**：REST 拉 session detail 返回 `primary_skill_snapshot`；Task 数组通过 `/api/sessions/:id/messages` 的投影 `turn.tasks` 字段（如已存在）或单独的 GET `/api/sessions/:id/plan`（TBD，后端如已提供则复用）。

两条路径最终都喂给 `useStepManifestView`，输出相同 StepInfo[]，验收 10 满足。**实现时需要确认**历史回放拿 Task 数组的具体接口是否已存在；若不存在，则补一个 `engine.get_tasks(session_id)` + 对应 REST 端点，返回 PLAN.yaml 经 `plan_data_to_tasks()` 展平的当前 Task 数组。

### 4.6 清理项（验收 8 / 9）

- 删除 `use-step-manifest-view.ts` 中"未命中 runtime 时 push 占位 pending StepInfo"那段。
- 全量 grep `snapshot.stages` / `snapshot?.stages` 在 `web/apps/web/src/components/ship-attack/` 下的使用点，**保留**阶段徽章渲染路径（`useStageGroups` 内部），**删除**步骤骨架预渲染路径。
- 后端 `_engine_primary_skill.py::build_primary_skill_snapshot` 不动（验收 9）；frontmatter 字段 `stages` 不动。

## 5. 需求 3 设计 — Session 命名与时间格式

### 5.1 Session 命名来源

现状：新建 session 时 `intent` 从用户首条消息或 "新建对话" 生成。本 v2 改为：

- 手动新建 session：初始 intent 为空或 placeholder；**当首个 skill 在对话窗中被触发时**，后端根据"绑定 skill"规则（见 §7）设置 intent 为 skill 的显示名。
- 设置 intent 的时机与"绑定 skill 持久化"是**同一动作**，避免两次写 SessionIndex。

落地点：`host/orchestrator/` 层捕获"首次 skill 调用"事件（见 §7.2），在同一个 callback 里：

```python
def _on_first_skill_triggered(session_id: str, skill_id: str, skill_display_name: str):
    session_index.update(
        session_id,
        bound_skill_id=skill_id,
        intent=skill_display_name,  # ← 需求 3.1
    )
```

验收 3.2（后续不再改名）：由于绑定 skill 本身不可变更（§7.1），且本 spec 不处理 parallel 命名链，intent 写一次后不再被本 spec 修改。

### 5.2 历史 session

不做迁移（验收 3.4）。历史 session 的 `intent` 保留原值（用户 intent 自由文本），`bound_skill_id` 字段为 NULL。前端渲染逻辑对两者一视同仁——都展示 `intent`。

### 5.3 并行拟制派生的子 session 的命名

现状 `ParallelLaunchButton.tsx:83` 在创建子 session 时设置 `intent = ${mode.name}方案`。本 spec 不改这条路径（验收 3.5）。

### 5.4 时间格式

改动点：`web/apps/web/src/components/ship-attack/left/ResultListItem.tsx` 的 `formatTime` 调用。把格式化函数从 `HH:mm` 改为 `YYYY-MM-DD HH:mm:ss`（使用 `date-fns` 或者 Intl，项目现有什么就用什么；简单地 `new Date(iso).toLocaleString('zh-CN', { hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).replace(/\//g, '-')` 也可）。

## 6. 需求 4 设计 — 卡片引用改为结论与关键输出文件两类

### 6.1 Quote 数据结构升级

`web/packages/core/src/stores/quote-store.ts` 现状 Quote 是单一形状。改为 discriminated union：

```ts
type ConclusionQuote = {
  kind: 'conclusion'
  sessionId: string
  stepNumber: number
  stageId: string | null
  text: string          // summary 文案
}

type FileQuote = {
  kind: 'file'
  sessionId: string
  stepNumber: number
  stageId: string | null
  path: string          // 相对 workspace 路径
  fileName: string
}

export type Quote = ConclusionQuote | FileQuote
```

现有 add/remove API 保持函数签名不变，payload 走 union；list 渲染时按 kind 分支展示标签（"结论" / "文件: xxx"）——验收 4.6。

### 6.2 卡片 UI

`center/StageCard.tsx`：

- **删除**：卡片头部原有的整卡 `<QuoteButton>`（验收 4.1）。
- **新增 A（结论）**：在 summary 文案区域旁（`summary.md` 内容展示区的末尾或标题侧）挂一个小按钮，onClick 调 `quoteStore.add({ kind: 'conclusion', ..., text: summaryText })`（验收 4.2 / 4.3）。
- **新增 B（每文件）**：文件列表（`step.files[]` 渲染区）里，每个文件行末尾挂一个小按钮，onClick 调 `quoteStore.add({ kind: 'file', ..., path, fileName })`（验收 4.4 / 4.5）。

### 6.3 全屏视图

`fullscreen/FullscreenStageCard.tsx` 复用 `StageCard`（或共用一个"卡片正文"子组件），两处按钮自然同步——验收 4.7。

### 6.4 Chip 渲染

`quote/QuoteChipList.tsx` 按 kind 分支：

```tsx
quotes.map((q) =>
  q.kind === 'conclusion'
    ? <Chip label={`结论 · 步骤 ${q.stepNumber}`} onRemove={...} />
    : <Chip label={`文件 · ${q.fileName}`} onRemove={...} />
)
```

## 7. 需求 5 设计 — 入口形态与 session-skill 绑定

### 7.1 后端数据模型扩展

在 `SessionIndex` 加一个新字段 `bound_skill_id: str | None`（nullable，历史 session 为 NULL）。

**落地位置**：`host/sessions/index.py`（SQLite schema migration，`ALTER TABLE sessions ADD COLUMN bound_skill_id TEXT`）。

**迁移**：启动时若发现 column 不存在则添加；不回填历史 session（历史 session 保持 NULL 即可）。

**API 暴露**：`GET /api/sessions/:id` 与 `GET /api/sessions` 列表项 `_session_to_dict()` 中加入 `bound_skill_id` 字段。

### 7.2 "首次触发 skill" 的捕获点

需求 5.5 里"首次触发"覆盖两种路径：

- 用户通过 `/` 斜杠显式调用 skill（经过工具路径 `GetSkillContent` / `Agent(skill_id=..)`）
- LLM 在对话中通过 function calling 自主调用 skill（同样经过上述工具）

两种路径都在 host 层落到**同一个 ToolProvider 分发**——在 `host/tool_host/` 的 skill 相关 ToolProvider 里统一拦截。伪代码：

```python
# 在 skill 相关工具执行前的 hook（PreToolUse）里
def _maybe_bind_skill(session_id: str, tool_name: str, args: dict):
    if tool_name in {"Agent", "GetSkillContent", "RunSkill", ...}:
        skill_id = extract_skill_id(tool_name, args)
        if skill_id and session_index.get(session_id).bound_skill_id is None:
            meta = skill_registry.get(skill_id)
            session_index.update(
                session_id,
                bound_skill_id=skill_id,
                intent=meta.display_name,  # 同步做需求 3.1
            )
            # 同步把该 skill 的 frontmatter 快照写到 .blade/primary-skill.json
            # （这原本在 session 创建时做；现在延后到首次绑定时做）
            write_primary_skill_snapshot(session_id, meta)
```

**关键取舍：延后 primary-skill.json 的写入**。现状 `Engine.create_session` 就写 primary-skill.json，但 v2 新建 session 时不知道 skill——所以把写入推迟到首次绑定，session_root 初始没有 primary-skill.json，前端 `useSessionSkillMeta` 读到 undefined 则回退到"空三栏骨架"。

### 7.3 后续非绑定 skill 的处理（验收 5.6）

第二次及以后的 skill 调用：不再触发上面的 `_maybe_bind_skill`（因为 `bound_skill_id` 已非空）。agent 可以正常执行这些非绑定 skill 的工具，PlanProgressTracker 也会正常更新 PLAN.yaml——但前端中间栏的渲染已经绑死在"primary-skill.json 的 stages + Task 数组"上，非绑定 skill 产生的 Task（如果它也写了 PLAN.yaml）会被渲染吗？

**取舍**：此时有两种情况：

- **情况 A**：非绑定 skill 也是通过 `Agent(skill_id=...)` 派生的**子 agent**，有自己独立的 session 和 PLAN——不影响父 session 的 PLAN.yaml，前端中间栏自然不受影响。
- **情况 B**：非绑定 skill 在父 session 内直接执行（极少见，需要 skill 作者特意设计），它会往父 session 的 PLAN.yaml 里写 task——这些 task 会出现在父 session 的 Task 数组中。

情况 B 下，当前的 useStepManifestView 合成逻辑会按 task.number 映射到 primary-skill snapshot 的 step.n——如果非绑定 skill 写的 task.number 恰好和绑定 skill 的 step.n 冲突，可能出现错位。

**处理方式**：情况 B 超出本 spec 的常见场景，先**不做**复杂过滤（需求 5.6 的"不渲染这些非绑定 skill 产出的 stage/step 事件"在"事件"层面本就不存在——因为后端从未发送过 stage 事件；Task 层面的过滤需要给 task 打上 "来自哪个 skill" 的归属标签，这属于后端 schema 改造，不在本 spec 范围）。验收 5.6 在 design 层面收敛为**"只要绑定 skill 唯一，中间栏就按 primary-skill.json 固定渲染"**，情况 B 下的行为按"当前合成逻辑不 crash 即可"接受。

如需严格支持情况 B，应归属 `260424-ship-attack-parallel/` 或单独开 issue 处理——本 spec 不承担。

### 7.4 URL 与成果表

- 前端 `ship-attack/ShipAttackPage.tsx` 路由表把 `/ship-attack?skill=xxx` 的读取路径全部删掉，`ParallelLaunchButton.tsx:47-62` 里读 URL query 的那段因为本 spec 保留并行按钮而**不动**——但要保证：`/ship-attack`（不带 query）能正常进入页面，显示全部 session（不过滤）。
- 成果表 REST 拉取改为 `GET /api/sessions?template_id=ship_attack` 之类的（具体 template_id 看现有 server 实现），不再追加 `?skill=xxx` 过滤。
- **重要兼容点**：旧的 ParallelLaunchButton 被保留，它读取 `?skill=xxx` 的代码也保留——但新流程下 URL 永远不带 `?skill`，所以这段代码永不触发。按 CLAUDE.md 的"不考虑向后兼容"，可以一并删掉；但此处删除属于 `260424-ship-attack-parallel/` 范围（因为那边要整个删 ParallelLaunchButton），**本 spec 保留不动**。

### 7.5 新建 session 按钮流程

`left/ResultList.tsx` 头部添加"新建 session"按钮（现有"方案拟制 / 并行拟制"两个按钮**保留**，新按钮与它们并列），点击：

```ts
async function handleNewSession() {
  const { session_id } = await sessionsApi.create({ template_id: 'ship_attack' })
  navigate(`/ship-attack?session=${session_id}`)  // 仅 session 参数，无 skill
  sessionStore.setActiveSessionId(session_id)
}
```

后端 `POST /api/sessions` 不设置 primary_skill_id（现状 `Engine.create_session` 的 primary_skill_id 参数改为 Optional）；`bound_skill_id` 初始为 NULL。前端切换到该 session 后：

- `useSessionSkillMeta` 拿到 undefined snapshot → 中间栏空骨架（无阶段徽章）
- 左栏对话窗可输入 → 用户在对话里触发 skill → 后端 §7.2 捕获 → 绑定完成 → snapshot 写入 → 下一次 `task:updated` 或 REST 刷新时中间栏涨出

## 8. 需求 6 设计 — 不改动范围的守护

纯声明性需求，无代码设计。实现 PR 里做到：

- 不改 `ParallelLaunchButton.tsx` / `ParallelLaunchDialog.tsx` / AskUserQuestion 相关文件。
- 不改 whatif 相关文件（`host/sessions/context.py::DEPRECATED_PREFIX` 等）。
- 不改 `FullscreenChatView.tsx` 除了阶段栏和引用按钮之外的部分。
- 不改 `left/LeftPanel.tsx` 布局（只改 `ResultListItem.tsx` 的时间格式 + 新建按钮 + URL query）。
- 不改 skill 意图识别相关 prompt。

## 9. API 变更总结

| 端点 | 变更 |
|---|---|
| `GET /api/sessions` | 返回 item 增加 `bound_skill_id` 字段；去掉可能存在的 `?skill=` 过滤（若已实现则保留语义但前端不再传） |
| `GET /api/sessions/:id` | 返回增加 `bound_skill_id` 字段；`primary_skill_snapshot` 在未绑定时可为 null |
| `POST /api/sessions` | 参数 `primary_skill_id` 改为 Optional；未传时不写 primary-skill.json |
| `GET /api/sessions/:id/plan`（TBD） | 若尚无此端点，新增一个返回 Task 数组的 GET，用于历史回放拿 Task；若后端已通过 `/messages` 返回 task，则沿用 |

## 10. 数据库 schema 变更

`workspace/.sessions.db` 的 `sessions` 表新增 `bound_skill_id TEXT NULL`，启动时 `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`（SQLite 3.35+ 支持 IF NOT EXISTS，项目现使用的 SQLite 版本需确认；若不支持，做 try/except）。

## 11. 测试策略

### 11.1 后端

- **SessionIndex schema migration**：在单元测试里构造旧 schema DB，验证启动后自动 ALTER，字段默认为 NULL。
- **bound_skill_id 写入**：mock skill 工具调用，验证第一次触发时 `bound_skill_id` + `intent` 同步写入；第二次触发时不改写。
- **primary-skill.json 延后写**：create_session 不带 primary_skill_id 时不写文件；首次绑定时写入。

### 11.2 前端

- **useStepManifestView 收敛**：
  - 给定 snapshot 含 5 个 step，Task 数组有 step 1/2/3，预期输出 3 条 StepInfo（不含 4/5）。
  - 空 snapshot + 非空 Task 数组：走 `deriveRuntimeSteps` fallback，输出按运行态。
- **阶段栏单开单收**：用 RTL 测试点击展开/再点击收起/点击另一个阶段切换展开。
- **阶段聚合状态**：stepsInStage 为空时 pending；含一个 failed 时 failed。
- **时间格式**：mock Date，验证渲染为 `YYYY-MM-DD HH:mm:ss`。
- **Quote 类型分支**：conclusion / file 两类 add 后，chip list 分别渲染对应 label。

### 11.3 集成

- **流式/历史一致性**：同一 session 同一时刻，分别走 WebSocket（`task:updated`）和 REST（`GET /api/sessions/:id` + `/plan`）加载，比较最终 StepInfo[]、阶段徽章、引用 chip 状态应一致（CLAUDE.md 硬要求）。
- **Chromium 146.0.7680.164 snap 回归用例**：在本环境打开 `/ship-attack` 并创建一个 session，验证"方案拟制 / 并行拟制"按钮（现状保留）+ 新增的"新建 session"按钮都可见不裁剪。由于本 spec 不修按钮本身，只是**把新建按钮做出来**——此验收主要针对新按钮的样式与现有按钮并列时不触发折叠/溢出 bug。

## 12. 安全 / 回归风险

- **SessionIndex 迁移失败**：启动时 ALTER TABLE 异常应降级为"本次启动不支持绑定 skill"，不要整进程崩；日志 warning 并继续（SessionIndex 的其他功能不受影响）。
- **首次绑定竞态**：若用户快速连点触发两次不同 skill 调用，需要用"单次赋值"语义（如 `UPDATE ... WHERE bound_skill_id IS NULL` 带 WHERE 条件）防竞态。
- **前端空 snapshot 分支**：改造后存在"session 已创建但 snapshot 仍为 null"的合法状态，所有 `snapshot?.stages` 用法必须是可选链、不 crash。
- **历史 session 渲染**：旧 session 的 `primary_skill_snapshot` 已存在，`bound_skill_id` 为 NULL——此时仍应按 snapshot 渲染阶段徽章（验收 5 未改变历史 session 的展示方式），intent 用旧值。

## 13. 实现顺序建议

1. **后端**：SessionIndex schema 扩展 + create_session 参数 Optional + skill 工具 PreHook 绑定逻辑 + API 字段补齐。
2. **前端共享层**：`quote-store.ts` 改 discriminated union（不破坏现有调用，先加新 kind，默认迁移 conclusion）。
3. **中间栏渲染**：`useStepManifestView` filter 收敛 + `StageStepBar` 折叠下拉 + `StageCard` 引用按钮改造。
4. **入口 & URL**：`ship-attack/ShipAttackPage.tsx` 去 `?skill=` 依赖 + `ResultList.tsx` 加"新建 session"按钮。
5. **时间格式** & 成果表条目更新。
6. **测试**：按 §11 补齐单元测试与集成校验。
7. **回归**：在 Chromium 146 snap 上人工点击验收；跑完现有 pytest 与 pnpm test。
