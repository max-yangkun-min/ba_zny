# 实施任务

按 design.md 的设计细粒度拆分。每个任务保持单文件/单函数级，尽可能可独立实现、独立测试。任务间依赖用 `_依赖：编号_` 标注，需求追溯用 `_需求：R编号.子号_`。

本 spec 不处理并行相关任务（按 requirements.md § 5.8 / § 6 拆到 `260424-ship-attack-parallel/`）。

## PR 路线图

| PR | 名称 | 覆盖需求 | 依赖 | 预计大小 |
|----|------|---------|------|---------|
| PR1 | 后端 SessionIndex 扩 `bound_skill_id` + create_session 参数 Optional | R5.5 / R5.7 | 无 | 中 |
| PR2 | 后端首次触发 skill 绑定 + primary-skill.json 延后写入 | R3.1 / R5.5 / R5.6 | PR1 | 中 |
| PR3 | 后端 API 暴露 `bound_skill_id` + 历史回放 Task 数组接口确认/补齐 | R2.10 / R5.7 | PR1、PR2 | 小 |
| PR4 | 前端阶段栏折叠交互（点击下拉/单开单收）| R1 | 无（不依赖后端改造） | 中 |
| PR5 | 前端 `useStepManifestView` 收敛为"只渲染运行态步骤" | R2.1-R2.10 | 无 | 小 |
| PR6 | 前端引用 chip 改为 discriminated union + 卡片双引用按钮 | R4 | 无 | 中 |
| PR7 | 前端入口去 `?skill=xxx` 依赖 + 新建 session 按钮 + 时间格式 | R3.3 / R3.4 / R5.1-R5.5 / R5.8 | PR1、PR3 | 中 |
| PR8 | 测试补齐 + Chromium 146 手动回归 | R1-R6 | PR1-PR7 | 小 |

---

## PR1 — 后端 SessionIndex 扩字段 + create_session 参数 Optional

### 数据层

- [ ] 1-1. `SessionInfo` 增加 `bound_skill_id: str | None = None` 字段
  - 文件：`host/src/blade_agent/host/sessions/models.py`（先 grep `class SessionInfo` 确认位置；v1 已有 `primary_skill_id`，本字段与其并列）
  - 如有 `_session_to_dict` / `_dict_to_session`，同步序列化
  - _依赖：无_
  - _需求：R5.7_

- [ ] 1-2. SessionIndex SQLite 迁移：`sessions` 表加 `bound_skill_id TEXT` 列
  - 文件：`host/src/blade_agent/host/sessions/index.py`
  - SCHEMA 版本升级：`PRAGMA user_version` 升一位 + `ALTER TABLE sessions ADD COLUMN bound_skill_id TEXT`
  - 老 DB 首次启动时执行 ALTER；column 已存在时 try/except 跳过
  - `INSERT` / `SELECT` / `create()` / `get()` / `list()` 全链路透传
  - _依赖：1-1_
  - _需求：R5.7_

### Engine / Create session

- [ ] 1-3. `engine.create_session()` 的 `primary_skill_id` 参数改为 Optional、不强制写 primary-skill.json
  - 文件：`host/src/blade_agent/host/engine.py` 或 `host/src/blade_agent/host/_engine_sessions.py`（先定位 create_session）
  - 当传入 `primary_skill_id` 时：按现行逻辑写 snapshot（保持 v1 行为）
  - 当未传时：不写 snapshot、不访问 skill_registry；SessionInfo 的 `primary_skill_id` 与 `bound_skill_id` 都为 None
  - _依赖：1-1_
  - _需求：R5.4 / R5.5_

- [ ] 1-4. 暴露 `engine.set_bound_skill(session_id, skill_id)` 公共方法
  - 文件：`host/src/blade_agent/host/engine.py`（与 create_session 同文件）
  - 语义：
    1. 读当前 SessionInfo，若 `bound_skill_id` 非空则直接返回（幂等、不覆盖）
    2. 从 `skill_registry.get(skill_id)` 取 SkillMeta
    3. 调 `build_primary_skill_snapshot(meta)` 生成 snapshot
    4. 调 `write_primary_skill_snapshot(session_id, snapshot)` 落盘
    5. 通过 SessionIndex `UPDATE sessions SET bound_skill_id = ?, intent = ? WHERE session_id = ? AND bound_skill_id IS NULL`（WHERE 防竞态，同时把 intent 写成 meta.display_name 覆盖 placeholder）
    6. 若该 UPDATE 实际影响 0 行（已被其他并发调用赋值），跳过 snapshot 写入（先读再判断；或改为"先写 snapshot，再 UPDATE；UPDATE 影响 0 行则删除多写的 snapshot"）
  - _依赖：1-2、1-3_
  - _需求：R3.1 / R5.5_

### 约束

- [ ] 1-5. `skills:resync` 不改 bound_skill_id
  - 文件：`server/src/blade_agent/server/routes/skills.py`
  - 代码无需新逻辑，单测覆盖"resync 后 bound_skill_id 未变"
  - _依赖：1-2_
  - _需求：R6.5_

### 单测校验

- [ ] 1-S1. 旧 schema DB 首次启动后自动补出 `bound_skill_id`
- [ ] 1-S2. `create_session()` 在不传 `primary_skill_id` 时不写 primary-skill snapshot，且 SessionInfo 两个 skill 字段都为空

---

## PR2 — 首次触发 skill 时自动绑定

- [ ] 2-1. 定位"首次 skill 调用"的拦截点
  - 候选：`host/src/blade_agent/host/hooks.py` 的 PreToolUse hook；或 `host/src/blade_agent/host/tool_host/skill.py` / `tool_host/fork.py` 内部入口
  - 选择标准：该点位能拿到当前 session_id + 工具名 + 工具参数（用于提取 skill_id），且对"斜杠调用"和"LLM function calling 自主调用"两种路径都生效
  - 实现时先 grep 现有 PreToolUse hook 使用位置决定
  - _依赖：无_
  - _需求：R5.5_

- [ ] 2-2. 在拦截点实现 `_maybe_bind_skill` 逻辑
  - 伪代码：
    ```python
    SKILL_ENTRY_TOOLS = {"Agent", "GetSkillContent", "RunSkill"}  # 实际名称以 tool_host/skill.py / fork.py 为准
    def _maybe_bind_skill(session_id, tool_name, args):
        if tool_name not in SKILL_ENTRY_TOOLS:
            return
        skill_id = _extract_skill_id(tool_name, args)  # 不同工具入参 schema 不同
        if not skill_id:
            return
        info = session_index.get(session_id)
        if info is None or info.bound_skill_id is not None:
            return  # 非本模块 session / 已绑定
        engine.set_bound_skill(session_id, skill_id)
    ```
  - 拦截失败不抛异常，仅 warning log，避免 block 工具调用
  - _依赖：1-4、2-1_
  - _需求：R5.5_

- [ ] 2-3. ship-attack session 的创建路径不传 `primary_skill_id`
  - 文件：server 端 `POST /api/sessions` 的处理入口（`server/src/blade_agent/server/routes/sessions.py`）
  - 当 `template_id == "ship_attack"`（或等价判据）且请求未传 `primary_skill_id` 时：engine.create_session 时也不传 → 走 1-3 的"不写 snapshot"分支
  - 此处保持对非 ship-attack 模板的行为不变
  - _依赖：1-3_
  - _需求：R5.4_

- [ ] 2-4. PreToolUse 拦截的单测
  - 文件：`tests/test_skill_binding.py`（新建）
  - 覆盖：
    - Case 1：未绑定 session 调 `GetSkillContent(skill_id="abc")` → bound_skill_id = "abc"，intent = skill 显示名，snapshot 文件写入
    - Case 2：已绑定 session 再次调 `GetSkillContent(skill_id="xyz")` → bound_skill_id 保持 "abc"，intent 不变
    - Case 3：调非 skill 入口工具（比如 Bash）→ bound_skill_id 保持 None
  - _依赖：2-2_
  - _需求：R5.5 / R5.6_

### 单测校验

- [ ] 2-S1. 首次 skill 调用只绑定一次，二次调用不覆盖 `bound_skill_id`
- [ ] 2-S2. 非 skill 工具调用不会触发绑定，也不会阻断工具执行

---

## PR3 — API 暴露 bound_skill_id + 历史回放 Task 接口确认

- [ ] 3-1. `GET /api/sessions` 列表项返回 `bound_skill_id`
  - 文件：`server/src/blade_agent/server/routes/sessions.py`
  - 找到 `_session_to_dict()` 或等价序列化函数，加 `"bound_skill_id": session.bound_skill_id`
  - _依赖：1-2_
  - _需求：R5.7_

- [ ] 3-2. `GET /api/sessions/:id` 详情返回 `bound_skill_id`；`primary_skill_snapshot` 在未绑定时返回 null
  - 文件：同 3-1
  - 未绑定时不访问 `read_primary_skill_snapshot`，或访问后若文件不存在返回 None（现状已有空路径处理）
  - _依赖：1-2、1-3_
  - _需求：R5.7 / R5.4_

- [ ] 3-3. 历史回放拿 Task 数组的接口确认
  - 目标：前端历史加载 session 时，除 `primary_skill_snapshot` 外还要拿到"当前 Task 数组"，以便渲染中间栏。
  - 调研：
    1. 看 `GET /api/sessions/:id/messages` 返回的 `TurnProjection` 里是否已含 tasks 字段（若有，前端走现有路径即可）
    2. 若无，新增 `GET /api/sessions/:id/plan`：后端读 `session_root/.blade/plan.yaml`，调 `plan_data_to_tasks()` 返回 Task 数组
  - 若需新增：
    - 文件：`server/src/blade_agent/server/routes/sessions.py`
    - Engine 层加 `get_tasks(session_id) -> list[dict]`（或直接在 route 内复用 `host/orchestrator/tasks.py::plan_data_to_tasks`）
    - 历史 session 无 plan.yaml 时返回空数组
  - _依赖：无_
  - _需求：R2.10_

### 单测校验

- [ ] 3-S1. `GET /api/sessions` 与 `GET /api/sessions/:id` 都暴露 `bound_skill_id`
- [ ] 3-S2. 历史加载拿到的 Task 数组与流式下发的 Task 数组在字段与数量上对齐

---

## PR4 — 前端阶段栏折叠交互

- [ ] 4-1. `useShipAttackStore` 增加 `expandedStageId` 状态
  - 文件：`web/apps/web/src/components/ship-attack/store.tsx`（或 `store.ts`）
  - 字段：`expandedStageId: string | null`
  - actions：`setExpandedStageId(id: string | null)`、`toggleStage(id: string)`（toggle 语义：当前 === id → null；否则 → id）
  - 切换 session 的 reset 路径（与 `selectedStepIndex` 同处）加一行 `expandedStageId = null`
  - _依赖：无_
  - _需求：R1.3 / R1.4 / R1.5_

- [ ] 4-2. `StageStepBar` 改为"只渲染阶段徽章 + 单阶段下拉"
  - 文件：`web/apps/web/src/components/ship-attack/stage-bar/StageStepBar.tsx`
  - 容器布局改为纵向 flex：上层是阶段徽章行（横向 flex），下层是可选的下拉容器
  - 每个阶段徽章：`<button onClick={() => toggleStage(stage.id)}>` 带 `data-expanded={expanded === stage.id}` 的视觉态
  - 下拉容器：`expandedStageId !== null` 时渲染 `<StageStepsDropdown stage={expandedStage} />`，否则不渲染
  - **位置对齐**：下拉容器要"正下方对齐被点击的阶段徽章"——用 flex 左 padding 或 grid column 对齐；若需复杂定位，用 CSS anchor positioning 或 Radix Popover（不引入新库，优先 flex 方案）
  - _依赖：4-1_
  - _需求：R1.1 / R1.2 / R1.3_

- [ ] 4-3. 新增 `StageStepsDropdown` 组件
  - 文件：`web/apps/web/src/components/ship-attack/stage-bar/StageStepsDropdown.tsx`（新建）
  - Props：`stage: StageGroup`
  - 内容：该阶段下的所有步骤 pill（复用现有 `StepPill` 组件），横向排列
  - 进出动画：CSS `max-height` transition 或 `motion-safe:transition-all`（项目现有动画风格）
  - _依赖：4-2_
  - _需求：R1.2_

- [ ] 4-4. 全屏视图复用同一 `StageStepBar`
  - 文件：查 `fullscreen/FullscreenStageCard.tsx` 或其他全屏入口，确认它渲染阶段栏的路径
  - 若已复用 `StageStepBar` 组件 → 无需额外改动
  - 若有独立 Compact 变体（`StageStepBarCompact.tsx`）→ 同步把折叠逻辑搬过去
  - _依赖：4-2_
  - _需求：R1.6_

- [ ] 4-5. 单级回退路径保留
  - 文件：`web/apps/web/src/components/ship-attack/stage-bar/use-stage-groups.ts` + 上层 `CenterPanel`
  - 确认：`useStageGroups` 在 `snapshot?.stages` 为空时返回 null；`StageStepBar` 返回 null；上层 fallback 到 `HorizontalStepBar`——这条链路不动
  - _依赖：无_
  - _需求：R1.7_

### 单测校验

- [ ] 4-S1. 点击某个阶段后展开，再点同一个阶段收起，再点另一个阶段切换展开
- [ ] 4-S2. `snapshot?.stages` 为空时，页面回退到 `HorizontalStepBar`

---

## PR5 — 中间栏步骤渲染收敛

- [ ] 5-1. `useStepManifestView` 收敛：只渲染 Task 数组实际涉及的步骤
  - 文件：`web/apps/web/src/components/ship-attack/hooks/use-step-manifest-view.ts`
  - 改动（见 design.md § 4.1）：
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
  - 保留：空 snapshot 时回退到 `deriveRuntimeSteps(tasks, outputFiles)`
  - _依赖：无_
  - _需求：R2.1 / R2.2_

- [ ] 5-2. 验证 `useStageGroups` 的阶段聚合在新逻辑下正确
  - 文件：`web/apps/web/src/components/ship-attack/stage-bar/use-stage-groups.ts`
  - 现状 `aggregateStatus` 对 `steps.length === 0` 已返回 pending（满足 R2.4）
  - 现状 `stage.steps.map(({n}) => stepByNumber.get(n)).filter(notNull)` 在 5-1 收敛后自动只含已出现的步骤
  - 验证：无需改代码，但要加一条单测（7-1 中）
  - _依赖：5-1_
  - _需求：R2.3 / R2.4_

- [ ] 5-3. 清理预渲染占位的死路径
  - 文件：`web/apps/web/src/components/ship-attack/hooks/use-step-manifest-view.ts`
  - 确认：5-1 改动把"未命中 runtime 时 push pending 占位"那段删除干净
  - grep：`web/apps/web/src/components/ship-attack/` 下所有 `snapshot.stages` / `snapshot?.stages` 使用点，确认只剩"阶段徽章渲染"路径（`useStageGroups` 内部 + `StageStepBar` 判空）
  - _依赖：5-1_
  - _需求：R2.8_

- [ ] 5-4. 前端历史回放接入 PR3-3 的 Task 接口
  - 文件：`web/apps/web/src/components/ship-attack/` 下调用 `useTaskStore` 初始化的入口；以及 `web/packages/core/src/api/sessions.ts` 若需加新接口
  - 根据 PR3-3 的确认结果：
    - 若 `/messages` 已含 tasks → 前端切 session 时从 turn projection 里抽取 tasks → `useTaskStore.setTasks(sessionId, tasks)`
    - 若新增 `/plan` 端点 → 加 `sessionsApi.getTasks(sessionId)`，在 session 切换时拉一次
  - _依赖：PR3-3、5-1_
  - _需求：R2.10_

### 单测校验

- [ ] 5-S1. `useStepManifestView` 只渲染运行态实际出现过的 step
- [ ] 5-S2. 同一 session 的流式和历史加载得到同一组阶段/步骤结构

---

## PR6 — 引用 chip 改造（结论 + 每文件）

- [ ] 6-1. `Quote` 类型改为 discriminated union
  - 文件：`web/packages/core/src/stores/quote-store.ts`（或 `web/apps/web/src/components/ship-attack/quote/quote-store.ts`，先确认位置）
  - 新类型（见 design.md § 6.1）：
    ```ts
    type ConclusionQuote = { kind: 'conclusion'; sessionId: string; stepNumber: number; stageId: string | null; text: string }
    type FileQuote = { kind: 'file'; sessionId: string; stepNumber: number; stageId: string | null; path: string; fileName: string }
    export type Quote = ConclusionQuote | FileQuote
    ```
  - `add` / `remove` / `clear` API 签名不变；内部按 kind 透传
  - _依赖：无_
  - _需求：R4.8_

- [ ] 6-2. `StageCard` 删除整卡引用按钮
  - 文件：`web/apps/web/src/components/ship-attack/center/StageCard.tsx`
  - 删除卡片头部的 `<QuoteButton>`（引用 content_snapshot 那个）
  - _依赖：6-1_
  - _需求：R4.1_

- [ ] 6-3. `StageCard` summary 区增加"引用结论"按钮
  - 文件：同 6-2
  - summary.md 文案展示区（或其标题侧）挂一个小按钮
  - onClick：`quoteStore.add({ kind: 'conclusion', sessionId, stepNumber, stageId, text: summaryText })`
  - 视觉风格与 6-4 文件引用按钮一致
  - _依赖：6-1、6-2_
  - _需求：R4.2 / R4.3_

- [ ] 6-4. `StageCard` 每个文件行增加独立引用按钮
  - 文件：同 6-2
  - 文件列表渲染区（`step.files.map(...)` 循环）里，每行尾部加按钮
  - onClick：`quoteStore.add({ kind: 'file', sessionId, stepNumber, stageId, path: file.path, fileName: file.fileName })`
  - _依赖：6-1、6-2_
  - _需求：R4.4 / R4.5_

- [ ] 6-5. `QuoteChipList` 按 kind 分支渲染标签
  - 文件：`web/apps/web/src/components/ship-attack/quote/QuoteChipList.tsx`
  - conclusion → 标签 `结论 · 步骤 {stepNumber}`
  - file → 标签 `文件 · {fileName}`
  - 引用发送到 agent 的 payload 格式按现有协议；若协议需区分两类，在此处也透传 kind
  - _依赖：6-1_
  - _需求：R4.6_

- [ ] 6-6. 全屏视图复用同一 StageCard
  - 文件：`fullscreen/FullscreenStageCard.tsx`
  - 若已复用 `StageCard` → 无需改动
  - 若独立实现 → 同步 6-2/6-3/6-4 的按钮改造
  - _依赖：6-2、6-3、6-4_
  - _需求：R4.7_

### 单测校验

- [ ] 6-S1. `Quote` 的两种 kind 都能正确进入 store，并在 chip 列表中显示不同标签
- [ ] 6-S2. StageCard 头部不再出现整卡引用按钮，summary 与文件行各自有独立引用按钮

---

## PR7 — 入口解绑 + 新建 session 按钮 + 时间格式

- [ ] 7-1. `SessionDetail` / `SessionInfo` schema 加 `bound_skill_id`
  - 文件：`web/packages/core/src/schemas/session.ts`
  - `bound_skill_id?: string | null`
  - 保留已有的 `primary_skill_id` + `primary_skill_snapshot` 字段不动（v1 模型）
  - _依赖：PR3-2_
  - _需求：R5.7_

- [ ] 7-2. `sessionsApi.createSession` 支持不传 `primary_skill_id`
  - 文件：`web/packages/core/src/api/sessions.ts`
  - 参数 `primary_skill_id` 改为 optional
  - _依赖：PR1-3_
  - _需求：R5.4_

- [ ] 7-3. `ResultList` 增加"新建 session"按钮
  - 文件：`web/apps/web/src/components/ship-attack/left/ResultList.tsx`
  - 新按钮与现有"方案拟制 / 并行拟制"按钮并列（不删除后者——requirements R5.8 + R6.1）
  - onClick：
    ```ts
    const { session_id } = await sessionsApi.createSession({ template_id: 'ship_attack' })  // 不传 primary_skill_id
    navigate(`/ship-attack?session=${session_id}`)                                           // URL 只带 session
    sessionStore.setActiveSessionId(session_id)
    ```
  - _依赖：7-2_
  - _需求：R5.4_

- [ ] 7-4. 去 `?skill=xxx` 查询参数依赖
  - 文件：grep `web/apps/web/src/components/ship-attack/` 下所有读取 `skill` URL query 的点
  - 候选：可能在 `ShipAttackPage.tsx` / `ShipAttackShell.tsx` / `ParallelLaunchButton.tsx`
  - **保留**：ParallelLaunchButton 里的 `?skill=` 读取路径（按 requirements R6.1 / R6.5，并行相关不动）——但要确认：当 URL 不带 skill 时 ParallelLaunchButton 能正确降级（不 crash、按钮该不显示就不显示）
  - **删除**：非 ParallelLaunchButton 的读取点（ShipAttackShell / Page 里的 skill 过滤）
  - _依赖：无_
  - _需求：R5.1 / R5.2_

- [ ] 7-5. 成果表不按 skill 过滤
  - 文件：查 `web/apps/web/src/components/ship-attack/left/ResultList.tsx` 的 sessions 来源
  - 若现状是 `useSessions(skill: string)` 之类的 hook → 改为不传 skill 过滤，获取所有 `template_id === 'ship_attack'` 的 session
  - 若后端 `/api/sessions` 支持 `?template_id=ship_attack`，直接传这个过滤即可
  - _依赖：无_
  - _需求：R5.3_

- [ ] 7-6. session 详情的空 snapshot 兼容
  - 文件：`web/apps/web/src/components/ship-attack/hooks/use-session-skill-meta.ts`（或 v2 版本 `use-session-primary-skill-meta.ts`）
  - 处理：`snapshot === null`（未绑定）时返回 `{ snapshot: undefined, ... }`，上层按"空三栏骨架"渲染
  - 中间栏上游组件（`ShipAttackShell` / `CenterPanel`）在 snapshot 为空 + tasks 为空时显示空态（"选择或创建一个会话"）
  - _依赖：PR3-2、5-1_
  - _需求：R5.4_

- [ ] 7-7. 时间格式改 `YYYY-MM-DD HH:mm:ss`
  - 文件：`web/apps/web/src/components/ship-attack/left/ResultListItem.tsx`
  - 替换 `formatTime`：使用 `new Date(iso).toLocaleString('zh-CN', { hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).replace(/\//g, '-')`；或引入 `date-fns` 的 `format`（视项目是否已用）
  - _依赖：无_
  - _需求：R3.3_

- [ ] 7-8. session 名字渲染：直接用 `intent`，不做前端拼接
  - 文件：`web/apps/web/src/components/ship-attack/left/ResultListItem.tsx`
  - 保持现状用 `session.intent`；后端写入时机 + 内容的正确性由 PR1-4 保证
  - 历史 session（intent 为旧的自由文本）也自然展示，不特殊处理
  - _依赖：PR1-4_
  - _需求：R3.1 / R3.2 / R3.4 / R3.5_

### 单测校验

- [ ] 7-S1. 点击新建 session 后不会带 `?skill=xxx`，且页面能切到空会话
- [ ] 7-S2. 成果表展示的时间格式精确到秒，session 名字直接来自 `intent`
- [ ] 7-S3. 页面首次加载时成果表不按 skill 过滤，能看到所有 ship-attack session

---

## PR8 — 测试补齐 + Chromium 146 回归

### 后端单测

- [ ] 8-1. SessionIndex 迁移单测
  - 文件：`tests/test_sessions_index_migration.py`（新建或复用现有）
  - 覆盖：旧 DB（无 `bound_skill_id`）首次启动 ALTER 成功 / create + 回读空 NULL / create 后 UPDATE 写入值
  - _依赖：PR1-2_
  - _需求：R5.7_

- [ ] 8-2. `engine.set_bound_skill` 幂等测试
  - 文件：`tests/test_engine_bound_skill.py`（新建）
  - 覆盖：
    - Case 1：未绑定 session 首次调 → 字段正确写入 + snapshot 文件写入 + intent 更新
    - Case 2：已绑定 session 再次调（不同 skill_id）→ 字段不变、snapshot 不覆盖、intent 不变
    - Case 3：并发两次调不同 skill_id → 只有一次生效（WHERE 子句防竞态验证）
  - _依赖：PR1-4_
  - _需求：R5.5_

- [ ] 8-3. PreToolUse 拦截单测（在 PR2-4 中已创建，此处复核）
  - _依赖：PR2-4_
  - _需求：R5.5 / R5.6_

- [ ] 8-4. session 列表 + 详情 API 返回 bound_skill_id
  - 文件：`tests/test_sessions_api.py`（或复用现有 session API 测试）
  - _依赖：PR3-1、PR3-2_
  - _需求：R5.7_

### 前端单测

- [ ] 8-5. `useStepManifestView` 收敛单测
  - 文件：`web/apps/web/src/components/ship-attack/hooks/__tests__/use-step-manifest-view.test.ts`（新建；若项目用 vitest 的话按 vitest；若无测试目录约定，先搜现有 `*.test.ts` 位置）
  - 覆盖：
    - Case 1：snapshot 含 5 个 step，tasks 数组覆盖 step 1/2/3 → 输出 3 条（不含 4/5）
    - Case 2：snapshot 空 + tasks 非空 → fallback 到 `deriveRuntimeSteps`
    - Case 3：snapshot 非空 + tasks 空 → 输出空数组
  - _依赖：PR5-1_
  - _需求：R2.1 / R2.2_

- [ ] 8-6. 阶段聚合单测
  - 文件：`web/apps/web/src/components/ship-attack/stage-bar/__tests__/use-stage-groups.test.ts`
  - 覆盖：某阶段 stepsInStage 为空 → pending / 含 failed → failed / 全 done → done
  - _依赖：PR5-2_
  - _需求：R2.3 / R2.4_

- [ ] 8-7. 阶段栏单开单收单测
  - 文件：`web/apps/web/src/components/ship-attack/stage-bar/__tests__/StageStepBar.test.tsx`
  - 用 RTL：点击展开 / 再点击收起 / 点击另一个阶段切换展开 / 切换 session 自动收起
  - _依赖：PR4_
  - _需求：R1.3 / R1.4 / R1.5_

- [ ] 8-8. Quote 类型分支单测
  - 文件：`web/packages/core/src/stores/__tests__/quote-store.test.ts`（或同目录下）
  - 覆盖：add conclusion → 列表里有 kind='conclusion' 的项 / add file → 同理 / 两类混合 add 后按顺序渲染
  - _依赖：PR6-1_
  - _需求：R4.6 / R4.8_

- [ ] 8-9. 时间格式化单测
  - 文件：`ResultListItem` 的同目录测试文件
  - mock Date，验证 `2026-04-23 14:30:45` 格式输出
  - _依赖：PR7-7_
  - _需求：R3.3_

### 集成

- [ ] 8-10. 流式/历史一致性校验
  - 手动：同一 session（已绑定 skill、已跑过几个 step、有 quote chip）
    - 路径 A：WebSocket 流式订阅（页面首次进入后新来的 task:updated）
    - 路径 B：REST 加载（关掉页面重开，从 `/api/sessions/:id` + `/plan` 或 `/messages` 拉）
  - 对比：阶段徽章集合一致 / 步骤 pill 集合一致 / 步骤状态一致
  - _依赖：所有前端 PR + PR3-3_
  - _需求：R2.10_

- [ ] 8-11. Chromium 146.0.7680.164 snap 手动回归
  - 在该环境打开 `/ship-attack`，验证：
    - "新建 session"按钮可见、不裁剪
    - 现存"方案拟制 / 并行拟制"按钮保持不动（requirements R6.1 声明不修 Chromium bug，此处仅确认新按钮不触发同类问题）
    - 阶段栏点击下拉交互正常
  - 记录结果到 PR8 对应 PR 的描述里
  - _依赖：所有前端 PR_
  - _需求：R3.3 注（Chromium 回归用例保留在测试说明中）_

### 类型检查 + lint

- [ ] 8-12. 全量 typecheck + lint
  - `uv run pytest`
  - `uv run ruff check core/src/ tui/src/ server/src/ tests/`
  - `cd web && pnpm typecheck && pnpm lint`
  - _依赖：所有 PR_
  - _需求：通用质量门禁_

---

## 不做（边界声明）

以下内容明确**不在本 spec 范围**，若实现中发现强关联应在 PR 描述里标注并走独立 issue / spec：

- 并行相关：`ParallelLaunchButton` / `ParallelLaunchDialog` 的删除、AskUserQuestion 弹卡 bug、`parallel: true` 字段、fork 子 session 逻辑、命名链追加
- whatif 重跑机制的任何改动
- 全屏对话视图除阶段栏和引用按钮外的改动
- skill 意图识别 prompt 改动
- 历史 session 的命名迁移 / 数据回填
- 非绑定 skill 在父 session 内直接执行时的 task 归属过滤（design.md § 7.3 情况 B）
