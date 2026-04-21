# 实施任务

按 design.md / design-v2.md 的设计细粒度拆分。每个任务保持单文件/单函数级，尽可能可独立实现、独立测试。任务间依赖用 `_依赖：编号_` 标注。

## v2 增量迁移（当前推进的主任务段）

PR1-PR7 已完成（v1 模型）。v2 引入 `SessionInfo.primary_skill_id` + 主 skill 配置快照，以下 PR8-PR10 在已有 UI / 数据层之上**增量替换数据源**，UI 组件结构保留。

| PR | 名称 | 覆盖需求 | 依赖 | 预计大小 |
|----|------|---------|------|---------|
| PR8 | 后端 primary_skill_id + snapshot 读写 + API 扩展 | v2 § 4 | PR1 | 大 |
| PR9 | 前端 useSessionPrimarySkillMeta + 各消费点改读 snapshot | v2 § 5 | PR8 | 中 |
| PR10 | 创建 session 入口显式绑定 primary_skill_id | v2 § 3.1 / § 5.3 | PR8 | 小 |

**不做**：老 session 自动回填（见 requirements.md 范围前提：v2 不兼容老 session，用户需重新创建）。

## v1 PRs（已完成）

| PR | 名称 | 覆盖需求 | 依赖 | 预计大小 |
|----|------|---------|------|---------|
| PR1 | 数据基础：SKILL.md 字段、API、session skillMeta hook | R0 范围前提 | 无 | 小 |
| PR2 | 阶段+步骤进度条 + manifest 合成 | R1 | PR1 | 中 |
| PR3 | ChatInput 扩展 + 全屏对话窗 + 草稿共享 | R3 | 无（部分依赖 PR2 的 StageStepBarCompact） | 中 |
| PR4 | 多方案并行按钮 | R2 | PR1 + PR3（读草稿） | 小 |
| PR5 | 引用（R4） | R4 | PR2 + PR3（共享 slotAboveTextarea） | 中 |
| PR6 | What-if 重跑（含 history 扩展） | R5 | PR5 | 大 |
| PR7 | 附件预览（共享组件改造，含 <img> 点击） | R6 | 无 | 小 |

---

## v2 · PR8 — 后端 primary_skill_id + snapshot + API

### 数据层

- [ ] v2-1. `SessionInfo` 增加 `primary_skill_id: str | None = None` 字段
  - 文件：`host/src/blade_agent/host/sessions/models.py`（或定义 SessionInfo 的位置，先 grep 确认）
  - 同步 `_session_to_dict` / `_dict_to_session`（如果有）序列化
  - _依赖：无_

- [ ] v2-2. SessionIndex SQLite 迁移：`sessions` 表加 `primary_skill_id TEXT` 列
  - 文件：`host/src/blade_agent/host/sessions/index.py`
  - SCHEMA 版本升级：`PRAGMA user_version` + `ALTER TABLE sessions ADD COLUMN primary_skill_id TEXT`
  - `INSERT` / `SELECT` 语句 / `create()` / `get()` / `list()` 全链路透传
  - _依赖：v2-1_

- [ ] v2-3. 主 skill 快照辅助方法
  - 位置：`host/src/blade_agent/host/sessions/manager.py` 新增 `write_primary_skill_snapshot(session_id, snapshot)` / `read_primary_skill_snapshot(session_id) -> dict | None`
  - 文件路径：`session_root/.blade/primary-skill.json`
  - 实现：json.dump / json.load；不存在返回 None
  - _依赖：无_

### Engine / Create session

- [ ] v2-4. `engine.create_session()` 增加 `primary_skill_id` 参数
  - 文件：`host/src/blade_agent/host/engine.py`（找到 create_session 定义；也可能在 `_engine_sessions.py`）
  - 传入时：
    1. resolve skill（`self._skill_registry.get(skill_id)` + 必要时 `resolve_skill` 把 skill 拉到 session workspace）
    2. skill 不存在 → 抛 `ValueError`（server 侧转 422）
    3. 写 `SessionInfo.primary_skill_id`
    4. 从 `SkillMeta` 构造 snapshot 字典（skill_id / title=display_name or skill_id / description / stages（StepSpec 列表） / parallel_modes / captured_at=now ISO）
    5. 调 `write_primary_skill_snapshot(session_id, snapshot)`
  - _依赖：v2-2、v2-3_

### REST API

- [ ] v2-5. `POST /api/sessions` 请求体加 `primary_skill_id?: str`
  - 文件：`server/src/blade_agent/server/routes/sessions.py`（找 `CreateSessionBody` 或等价模型）
  - skill 不存在时返回 422 + `{"detail": "Skill '{id}' not found"}`
  - _依赖：v2-4_

- [ ] v2-6. `GET /api/sessions/{session_id}` 返回体加 `primary_skill_id` + `primary_skill_snapshot`
  - 文件：`server/src/blade_agent/server/routes/sessions.py`（找 session detail 路由）
  - engine 层加 `get_session_detail(session_id)` 辅助方法（如果不存在）：
    1. 调 `self._session_manager.get_session_info()` 拿 SessionInfo
    2. 调 `read_primary_skill_snapshot(session_id)` 拿 snapshot
    3. 组合返回
  - _依赖：v2-2、v2-3_

### 约束

- [ ] v2-7. `POST /api/sessions/{id}/skills:resync` 不改 primary_skill_id
  - 文件：`server/src/blade_agent/server/routes/skills.py`
  - 代码无需新逻辑，但测试要覆盖"resync 后 primary_skill_id 未变"
  - _依赖：v2-2_

### 测试

- [ ] v2-8. SessionIndex 迁移单测
  - 覆盖：旧 db 新开 ALTER TABLE 成功 / create + 回读 / 空 primary_skill_id 可存 NULL
  - _依赖：v2-2_

- [ ] v2-9. create_session primary_skill_id 集成测试
  - Case 1：传合法 skill_id → session 有 primary_skill_id，snapshot 文件存在且字段正确
  - Case 2：传不存在 skill_id → 返回 422
  - Case 3：不传 → session.primary_skill_id = None，无 snapshot
  - _依赖：v2-4、v2-5_

- [ ] v2-10. session detail API 测试
  - 覆盖：返回体含 primary_skill_id + primary_skill_snapshot
  - 覆盖：无绑定 session 的 snapshot 字段返回 null
  - _依赖：v2-6_

---

## v2 · PR9 — 前端切换到 snapshot 数据源

- [ ] v2-11. `SessionInfo` / `SessionDetail` schema 加字段
  - 文件：`web/packages/core/src/schemas/session.ts`
  - `primary_skill_id?: string | null`
  - `primary_skill_snapshot?: PrimarySkillSnapshot | null`
  - 新增 `PrimarySkillSnapshot` interface（字段对齐 v2-4 的 snapshot 结构）
  - _依赖：v2-6_

- [ ] v2-12. 新 hook `useSessionPrimarySkillMeta`
  - 位置：`web/apps/web/src/components/ship-attack/hooks/use-session-primary-skill-meta.ts`
  - 调 `sessionsApi.getSession(sessionId)` 拿 detail，读 `primary_skill_id` + `primary_skill_snapshot`
  - 返回 `{ snapshot, unsupported: UnsupportedReason | null, isLoading }`，unsupported kind：
    - `no_primary`：primary_skill_id 为空 → 文案"本会话未绑定作战流程 skill"
    - `snapshot_missing`：有 id 但 snapshot 为 null → 文案"会话的 skill 配置未初始化完成"
  - _依赖：v2-11_

- [ ] v2-13. `ShipAttackShell` 改用新 hook
  - 文件：`web/apps/web/src/components/ship-attack/ShipAttackShell.tsx`
  - 替换 `useSessionSkillMeta` → `useSessionPrimarySkillMeta`
  - banner 文案改读新 unsupported
  - _依赖：v2-12_

- [ ] v2-14. StageStepBar / StageStepBarCompact 改读 snapshot.stages
  - 文件：`web/apps/web/src/components/ship-attack/stage-bar/StageStepBar.tsx` + Compact
  - 把 `useSessionSkillMeta().skill?.stages` 替换为 `useSessionPrimarySkillMeta().snapshot?.stages`
  - _依赖：v2-12_

- [ ] v2-15. `useStepManifestView` 改读 snapshot.stages
  - 文件：`web/apps/web/src/components/ship-attack/hooks/use-step-manifest-view.ts`
  - 输入类型 `SkillDetail` → `PrimarySkillSnapshot`（字段结构一致，类型改名）
  - _依赖：v2-12_

- [ ] v2-16. `ParallelLaunchButton` 改读 snapshot.parallel_modes
  - 文件：`web/apps/web/src/components/ship-attack/parallel/ParallelLaunchButton.tsx`
  - 同样把 skill detail 换成 snapshot
  - _依赖：v2-12_

- [ ] v2-17. 清理 v1 的 `useSessionSkillMeta`
  - 文件：`web/apps/web/src/components/ship-attack/hooks/use-session-skill-meta.ts`
  - 确认所有调用方都切到 v2-12 的新 hook 后删除
  - _依赖：v2-13、v2-14、v2-15、v2-16_

- [ ] v2-18. 验收：typecheck + 手工触发 snapshot 读取
  - `cd web && pnpm -r typecheck`
  - 打开绑定了主 skill 的 session，确认 StageStepBar/ParallelLaunchButton 正常
  - 打开未绑定 session，确认 banner 显示"未绑定作战流程 skill"
  - _依赖：v2-11 至 v2-17_

---

## v2 · PR10 — 创建 session 入口显式绑定

- [ ] v2-19. `sessionsApi.createSession` 签名加 `primary_skill_id` 参数
  - 文件：`web/packages/core/src/api/sessions.ts`
  - 参数顺序：`createSession(intent, template_id, primary_skill_id?)` 或改为 options 对象；看现状决定（避免 breaking 其他调用方）
  - _依赖：v2-5_

- [ ] v2-20. ship-attack 入口创建 session 时传 primary_skill_id
  - 相关位置（grep 所有 createSession 调用点）：
    - `useShipAttackSend` 的 `ensureSessionForUpload` / `handleSend`（v1 在这里 lazy create，需要知道"这是 ship-attack 入口"才带 primary_skill_id——可能需要额外 context，见 v2-21）
    - `ParallelLaunchButton` 的 launch 循环（并行 session 也需要带同一 primary_skill_id）
  - 关键问题：`useShipAttackSend.ensureSessionForUpload` 在"无 session 状态下发送"时才 create，此时它从哪里拿 primary_skill_id？——从**当前路由 / URL / props** 传入
  - _依赖：v2-19_

- [ ] v2-21. ship-attack 路由层带 `primary_skill_id` 参数
  - 方案候选：
    - A. URL query：`/ship-attack?skill=航母编队多轴反舰饱和打击`
    - B. 专用路由：`/ship-attack/:skillId`
    - C. 一个"skill 入口页"选完 skill 再进入，通过 store / context 传递
  - 推荐 A：URL 可分享，`ShipAttackShell` / `useShipAttackSend` 直接读 URL
  - 若无 `skill` 参数，ensureSessionForUpload 拒绝创建（banner 引导用户从 skill 入口进入）
  - _依赖：v2-20_

- [ ] v2-22. 验收：创建新 session 全流程
  - 从带 `?skill=xxx` 的 URL 进入 → 发消息 → 自动创建 session 且 primary_skill_id 写入 → 页面骨架正常
  - 多方案并行启动的 N 个 session 都带同一 primary_skill_id
  - _依赖：v2-19、v2-20、v2-21_

---

## v1 任务（保留供追溯）

以下是 v1 时期的 task 列表。v1 PR 已全部完成，不再执行这些任务，但文字保留以便追溯当时的决策和实现路径。若 v2 迁移过程中对某个 v1 组件做了语义替换，相关 task 会在上面的 v2 段落显式覆盖。

---

## PR1 — 数据基础

### 后端

- [ ] 1. 新增 `StepSpec` dataclass
  - 文件：`host/src/blade_agent/host/skills/registry.py`
  - `@dataclass(slots=True, frozen=True)` + `n: int`、`label: str`
  - _依赖：无_ · _需求：R1（manifest 数据源）_

- [ ] 2. 新增 `StageSpec` dataclass
  - 同文件，字段：`id: str`、`name: str`、`steps: tuple[StepSpec, ...]`
  - _依赖：1_ · _需求：R1_

- [ ] 3. 新增 `ParallelMode` dataclass
  - 同文件，字段：`id: str`、`name: str`、`prompt_hint: str`
  - _依赖：无_ · _需求：R2_

- [ ] 4. 扩展 `SkillMeta`
  - `stages: tuple[StageSpec, ...] = ()`、`parallel_modes: tuple[ParallelMode, ...] = ()`
  - _依赖：2、3_

- [ ] 5. 改造 `_parse_frontmatter` 保留嵌套结构
  - `registry.py:111-128`，改返回 `dict[str, Any]`
  - `sandbox` 特殊分支保留；现有字符串字段调用方加 `str()` 适配
  - _依赖：无_

- [ ] 6. 新增 `_extract_stages`
  - 实现见 design.md § 3.1：逐条校验 stage 的 id/name 和 steps 数组，steps 元素校验 n/label，失败跳过
  - _依赖：2、5_

- [ ] 7. 新增 `_extract_parallel_modes`
  - 校验 id/name/prompt_hint 三字段
  - _依赖：3、5_

- [ ] 8. `SkillRegistry._scan` 调用新函数填充 meta
  - `registry.py:265-305`
  - _依赖：4、6、7_

- [ ] 9. stages.n sanity check
  - 扫 `scripts/step*_*.py` 拿真实编号集合，对比 frontmatter 声明的 n
  - 不匹配 `logger.warning` 不 raise
  - _依赖：8_

- [ ] 10. `GET /api/skills/{skill_id}` 序列化新字段
  - `server/routes/skills.py` 的 `get_skill()`
  - StepSpec → `{"n": int, "label": str}`
  - _依赖：4_

- [ ] 11. 后端单测 `tests/test_skill_registry_stages.py`
  - Case：完整字段解析、缺字段、n 引用不存在、step 缺 n 或 label、parallel_mode 缺字段
  - _依赖：6、7、9_

- [ ] 12. 后端单测 `tests/test_skills_api.py` 扩展
  - 断言 `GET /api/skills/:id` 返回体含 stages（含嵌套 steps[{n, label}]）和 parallel_modes
  - _依赖：10_

### 前端

- [ ] 13. `schemas/skill.ts` 加 interface
  - 新增 `StepSpec`、`StageSpec`、`ParallelMode`
  - `SkillDetail` 加可选 `stages?`、`parallel_modes?`
  - _依赖：无_

- [ ] 14. 新建 `use-session-skill-meta.ts`
  - 位置：`components/ship-attack/hooks/use-session-skill-meta.ts`
  - 实现见 design.md § 4.2
  - 调 `sessionsApi.listSessionSkills(sid)`（既有 API，注意方法名）
  - 长度校验：返回结构化 `unsupported: UnsupportedReason | null`（含 `kind: "no_skill" | "multiple_skills"` 和友好文案 `message`），不是简单错误字符串
  - 长度 = 1 时调 `skillsApi.getSkill(skillId)`（既有 API，注意方法名）
  - 返回 `{ skill, unsupported, isLoading }`
  - _依赖：13_

- [ ] 15. `ShipAttackShell` 接信息性 banner
  - 读 `useSessionSkillMeta()`，`unsupported` 非空时显示**信息性提示 banner**（友好文案 + 引导"新建一个专用 session"），**不是红色错误样式**
  - 进入此态时**不**渲染三栏
  - 文案直接读 `unsupported.message`
  - _依赖：14_ · _需求：R0（本期预期拒绝场景，非异常）_

### 配置

- [ ] 16. `航母编队多轴反舰饱和打击/SKILL.md` 追加 frontmatter
  - 3 个 stage；每个 step 含 n 和 label（label 映射到当前代码里 `store.tsx:10-28` 的 LABEL_MAP，然后可以把 LABEL_MAP 删掉）
  - 3 个 parallel_mode
  - _依赖：无_

- [x] 17. 清理前端 LABEL_MAP — **延后到 PR2**
  - 原计划：`web/apps/web/src/components/ship-attack/store.tsx:10-28` 删掉硬编码映射
  - 延后理由：LABEL_MAP 当前被 `formatStepLabel()` 使用（`store.tsx:67`）。删除前需要有替代方案，也就是 PR2 task 20-21 的 `useStepManifestView`（从 frontmatter 读 label）。单独在 PR1 删 LABEL_MAP 会造成已运行步骤回归到"目录名后缀"显示
  - 本 PR1 已完成的前置：SKILL.md 已配 label，`SkillDetail.stages[].steps[].label` 已通过 API 暴露
  - 实际清理动作合并到 PR2 的 task 19/21
  - _依赖：16（SKILL.md 已配好）_

### 验收

- [ ] 18. 手工验证 PR1
  - `curl /api/skills/航母编队多轴反舰饱和打击` 返回体结构正确
  - `uv run pytest tests/test_skill_registry_stages.py tests/test_skills_api.py`
  - `cd web && pnpm typecheck`
  - 打开未绑定 skill 的 session → 页面显示错误 banner
  - _依赖：以上全部_

### 可测校验

- 后端结构校验：
  - 运行 `uv run pytest tests/test_skill_registry_stages.py tests/test_skills_api.py`
  - 预期：新增的 `stages[].steps[{n,label}]` 与 `parallel_modes[]` 用例全部通过
- API 返回校验：
  - 启动服务后请求 `GET /api/skills/航母编队多轴反舰饱和打击`
  - 预期：返回 JSON 中存在 `stages`、`parallel_modes`，且 `stages[*].steps[*]` 同时包含 `n` 与 `label`
- 前端类型校验：
  - 运行 `cd web && pnpm typecheck`
  - 预期：`useSessionSkillMeta`、`SkillDetail` 新字段无类型错误
- 范围前提校验：
  - 用一个 0 skill 或多 skill session 打开 `/ship-attack`
  - 预期：出现信息性 banner，页面不渲染三栏主体

---

## PR2 — 阶段+步骤进度条 + manifest 合成

### 合成层

- [ ] 19. 抽 `deriveRuntimeSteps` 纯函数
  - 从 `store.tsx:70-102` 的 `useDerivedSteps` 抽出
  - 只返回已跑的 step（保持现有语义）
  - _依赖：无_

- [ ] 20. 新建 `use-step-manifest-view.ts`
  - 位置：`components/ship-attack/hooks/use-step-manifest-view.ts`
  - 实现见 design.md § 4.3：无 stages 回退 runtime；有 stages 则合成完整骨架；已运行 step 的 title 优先用 runtime，空时回退到 frontmatter label
  - _依赖：14、19_

- [ ] 21. `useShipAttackStore` 改用 `useStepManifestView`
  - `store.tsx` 替换 `useDerivedSteps` 为 `useStepManifestView(skillMeta, tasks, outputFiles)`
  - `skillMeta` 来自 `useSessionSkillMeta`
  - _依赖：14、20_

- [x] 22. 单测 `use-step-manifest-view.test.ts` — **延后**
  - 延后理由：`apps/web` 当前没有 vitest 配置和 test script（仅 `packages/core` 有）。给 apps/web 加测试基础设施是独立工作，超出 PR2 单 task 范围
  - 临时替代：合成逻辑通过 PR2 末尾手工验证（task 34）覆盖
  - 后续工作：另开 PR 给 apps/web 加 vitest 配置，再补本 task
  - 原 case 仍记录供未来参考：
    - Case 1：无 stages → 返回 runtimeSteps
    - Case 2：有 stages、runtime 部分覆盖 → 合成完整骨架，未跑的为 pending + frontmatter label
    - Case 3：runtime 有 stepTitle → 合成保留 runtime title
    - Case 4：runtime stepTitle 为空 → 回退 frontmatter label
  - _依赖：20_

### 进度条组件

- [ ] 23. 新建 `use-stage-groups.ts`
  - 位置：`components/ship-attack/stage-bar/use-stage-groups.ts`
  - `useStageGroups(steps, stages)`：stages 空 → null；按 `stage.steps[].n` 过滤聚合
  - 聚合规则复用 `task-hierarchy.ts:13-18` 的 `getGroupStatus`
  - _依赖：无_

- [ ] 24. 单测 `use-stage-groups.test.ts`
  - 四态聚合正确
  - _依赖：23_

- [ ] 25. 抽 `StepPill` 组件
  - 位置：`components/ship-attack/stage-bar/StepPill.tsx`
  - 从 `left/HorizontalStepBar.tsx` pill 渲染逻辑抽出
  - Props：`step, onClick, selected, compact?, rerunning?`
  - `rerunning=true` 时显示黄底 + refresh-ccw icon（为 PR6 预留）
  - `HorizontalStepBar` 改用 `StepPill`
  - _依赖：无_

- [ ] 26. 新建 `StageStepBar.tsx`
  - 位置：`components/ship-attack/stage-bar/StageStepBar.tsx`
  - 读 `useShipAttackStore(s => s.steps)` + `useSessionSkillMeta`
  - `useStageGroups` 返回 null 时 return null
  - 两行：阶段条（4 态视觉）+ 步骤条（复用 StepPill）
  - _依赖：14、23、25_

- [ ] 27. `useShipAttackStore` 加 `selectedStageId` + `selectStage`
  - `selectStage(id)`：查阶段的第一个 step.n → 找 index → 调 `selectStep(idx)` + `requestScrollToStep(idx)`
  - _依赖：无_

- [ ] 28. `StageStepBar` 接入点击
  - 阶段徽章 → `selectStage(stage.id)`
  - 步骤徽章 → `selectStep(idx) + requestScrollToStep(idx)`
  - _依赖：26、27_

- [ ] 29. `CenterPanel` 顶部渲染 `StageStepBar`
  - `center/CenterPanel.tsx` 顶部条件渲染
  - _依赖：26_

- [ ] 30. stages 存在时隐藏 `HorizontalStepBar`
  - `left/LeftPanel.tsx:159-163` 条件改为 `steps.length > 0 && !hasStages`
  - _依赖：29_

### 三栏联动

- [ ] 31. `SteppedMessageView` 消息 wrapper 加 DOM 属性
  - `center/SteppedMessageView.tsx` 每个消息 wrapper 加 `data-entry-id={message.entry_id}`（注意字段是 entry_id）
  - _依赖：无_

- [ ] 32. `SteppedMessageView` 订阅 scrollToStep
  - 实现见 design.md § 4.4
  - 用 `useMessageStepMap` 拿 stepRanges，找 entry_id 对应的 DOM
  - `element.scrollIntoView({ behavior: "smooth", block: "start" })`
  - 完成后 `clearScrollRequest()`
  - _依赖：31_

- [ ] 33. 右栏行为验证
  - `selectStep(idx)` 变化时 `RightPanel` 自动切换 detail pane（免改）
  - 写一条手工验证步骤而非代码
  - _依赖：28_

### 验收

- [ ] 34. 手工验证 PR2
  - 跑航母编队 skill → 进度条显示全部 9 步（未跑的显示 frontmatter label）
  - 点阶段徽章 → 左中右三栏联动
  - 跑无 stages 的 skill → 新条消失，旧 HorizontalStepBar 保留
  - _依赖：以上全部_

### 可测校验

- 合成逻辑校验：
  - 运行 `cd web && pnpm test -- --run use-step-manifest-view.test.ts use-stage-groups.test.ts`
  - 预期：无 stages 回退、有 stages 补全、runtime title 优先、阶段聚合四态全部通过
- UI 降级校验：
  - 打开一个未声明 `stages` 的 skill session
  - 预期：中栏顶部不显示 `StageStepBar`，左栏旧 `HorizontalStepBar` 仍显示
- 全量骨架校验：
  - 打开航母编队 session 且只跑出前 1-2 步
  - 预期：进度条仍展示 1-9 全部步骤，未开始步骤标题来自 frontmatter `label`
- 三栏联动校验：
  - 点击阶段徽章与步骤徽章各一次
  - 预期：左栏滚动到对应消息、中栏滚动到对应卡片、右栏切换到对应 step detail

---

## PR3 — ChatInput 扩展 + 全屏 + 草稿共享

### ChatInput 扩展

- [ ] 35. `ChatInput` 加 `slotAboveTextarea` prop
  - `web/packages/core/src/components/chat/ChatInput.tsx`
  - 可选 `ReactNode`，渲染在 textarea 正上方
  - 不传时行为不变
  - _依赖：无_

- [ ] 36. `ChatInput` 加 `externalDraft` prop
  - 签名：`externalDraft?: { value: string; setValue: (v: string) => void }`
  - 传入时用 external 覆盖内部 useState
  - 不传时沿用内部 state（向后兼容）
  - _依赖：无_

- [ ] 37. `ChatInput` 加 `externalAttachments` prop
  - 同 36 的模式
  - `externalAttachments`: `{ value: FileComposerAttachment[]; setValue: (a: FileComposerAttachment[]) => void }`
  - **复用现有 `FileComposerAttachment` 类型**（不引入新类型 `FileAttachment` / `UploadTask`）
  - 上传状态已通过 `attachment.status` 字段内嵌，不需要独立的 `externalUploadQueue`
  - 注意：`ChatInput.tsx:85` 附近当前 attachments 内部管理要做对等的 external 切换
  - _依赖：无_

### 草稿 Store

- [ ] 38. 新建 `chat-draft-store.ts`
  - 位置：`web/apps/web/src/components/ship-attack/chat-draft-store.ts`
  - Zustand store 只两个 `Record<string, ...>` 字段：
    - `drafts: Record<sessionId, string>`（文本）
    - `attachments: Record<sessionId, FileComposerAttachment[]>`（附件含内嵌上传状态）
  - action：`setDraft / setAttachments / clearAll`
  - 不持久化（刷新即丢，符合"草稿"语义）
  - _依赖：无_

- [ ] 39. 单测 `chat-draft-store.test.ts`
  - 基本 CRUD；按 sessionId 隔离
  - _依赖：38_

### 全屏视图

- [ ] 40. `ShipAttackShell` 加 `fullscreen` 状态
  - `ShipAttackShell.tsx` useState
  - _依赖：无_

- [ ] 41. 抽 `useShipAttackSend` hook
  - 位置：`components/ship-attack/hooks/use-ship-attack-send.ts`
  - 将 `LeftPanel.handleSend` + `ensureSessionForUpload` 外迁
  - _依赖：无_

- [ ] 42. `LeftPanel` 改用 hook + external draft
  - `left/LeftPanel.tsx`
  - `handleSend` 替换为 `useShipAttackSend()`
  - `ChatInput` 传 `externalDraft` + `externalAttachments`（读 `useChatDraftStore`，不需要 `externalUploadQueue`，上传状态内嵌在 attachment）
  - _依赖：35、36、37、38、41_

- [ ] 43. `LeftPanel` 标题栏加全屏按钮
  - `left/LeftPanel.tsx:135-139` 标题右侧 `Maximize2` icon 按钮
  - `onClick → onEnterFullscreen`（从 prop 接）
  - _依赖：40_

- [ ] 44. 新建 `StageStepBarCompact.tsx`
  - 位置：`stage-bar/StageStepBarCompact.tsx`
  - 共享 `useStageGroups`、`StepPill(compact=true)`
  - _依赖：23、25_

- [ ] 45. 新建 `FullscreenChatView.tsx`
  - 位置：`components/ship-attack/fullscreen/FullscreenChatView.tsx`
  - 布局：返回键 + 标题 + `StageStepBarCompact` + `SteppedMessageView` + `ChatInput`
  - `ChatInput` 传同样的 `externalDraft` + `externalAttachments`（读同一个 store），实现草稿共享
  - 共用 `useShipAttackSend`
  - _依赖：36、37、38、41、44_

- [ ] 46. `ShipAttackShell` CSS 显隐挂载两视图
  - 实现见 design.md § 4.5
  - 两个视图 **并存 DOM**，display 切换
  - _依赖：40、45_

### 测试

- [ ] 47. 单测：全屏切换下草稿一致
  - 在 `LeftPanel` 的 ChatInput 输入文本 → 切全屏 → `FullscreenChatView` 的 ChatInput 显示同样文本
  - _依赖：42、45_

- [ ] 48. 手工验证 PR3
  - 点全屏按钮进入；打 10 个字不发；切回三栏 → 文字仍在
  - 上传图片不发 → 全屏切回仍在
  - 缩略条点阶段/步骤 → 全屏内消息滚动到对应位置
  - _依赖：以上全部_

### 可测校验

- 组件兼容校验：
  - 运行 `cd web && pnpm typecheck`
  - 预期：`ChatInput` 新增 `slotAboveTextarea`、`externalDraft`、`externalAttachments` 后，非 ship-attack 调用方零改动通过编译
- 草稿共享校验：
  - 在三栏输入未发送文本并挂 1 个附件后切到全屏，再切回三栏
  - 预期：文本、附件、上传状态保持同一份，不丢失、不重置
- 挂载稳定性校验：
  - 流式输出过程中切换全屏
  - 预期：消息流不中断，历史不重置，滚动位置保持
- 全屏交互校验：
  - 点击缩略进度条中的阶段/步骤
  - 预期：全屏消息区滚动到对应锚点，输入框行为与三栏模式一致

---

## PR4 — 多方案并行

- [ ] 49. 新建 `ParallelLaunchButton.tsx`
  - 位置：`components/ship-attack/parallel/ParallelLaunchButton.tsx`
  - 读 `useSessionSkillMeta`，`skill.parallel_modes` 空时 return null
  - icon `git-branch` + 文字 "多方案并行"
  - useState 管理浮层开关
  - _依赖：14_

- [ ] 50. 新建 `ParallelLaunchDialog.tsx`
  - 同目录
  - Props：`modes`、`initialText`、`onLaunch`、`onClose`
  - 勾选列表 + 基准任务 textarea + "启动 N 个方案"
  - 按钮 disabled 当 selected.size=0
  - _依赖：无_

- [ ] 51. 单测 `ParallelLaunchDialog.test.tsx`
  - 勾选 2 个 + 输入基准文字 + 点启动 → onLaunch 收到 2 个 mode + baseText
  - _依赖：50_

- [ ] 52. `ParallelLaunchButton` 打开时预填 initialText
  - 从 `useChatDraftStore.drafts[currentSessionId]` 读当前草稿
  - _依赖：38、49_

- [ ] 53. 并行启动逻辑
  - 在按钮组件内或 `use-parallel-launch.ts`
  - 循环调 `sessionsApi.createSession(\`${mode.name}方案\`, currentSession.template_id)`（注意方法名 createSession，传 template_id）
  - 成功后立即 `getSocket().send(session_id, \`${mode.prompt_hint}\n\n${baseText}\`, "executing")`
  - 某次 create 失败 toast，不回滚
  - _依赖：49、50、52_

- [ ] 54. 挂到左栏标题栏
  - `left/LeftPanel.tsx` 标题栏，按钮放在全屏按钮左侧
  - _依赖：49、43_

- [ ] 55. 手工验证 PR4
  - 航母编队 skill 下按钮出现；弹浮层含基准任务输入
  - 勾 2 个 + 填文字 → 启动 → 成果表新增 2 条 session，`template_id` 继承
  - _依赖：以上全部_

### 可测校验

- 对话框交互校验：
  - 运行 `cd web && pnpm test -- --run ParallelLaunchDialog.test.tsx`
  - 预期：勾选项数量、`baseText` 传递、禁用态逻辑全部通过
- 草稿预填校验：
  - 在当前 ChatInput 输入一段未发送草稿后打开“多方案并行”
  - 预期：弹层中的“基准任务描述”自动带出当前草稿
- 会话继承校验：
  - 勾选 2 个维度并启动
  - 预期：新建的 2 个 session 都继承当前 session 的 `template_id`
- 首条消息校验：
  - 查看两个新 session 的首条用户消息
  - 预期：格式均为 `{prompt_hint}\n\n{基准任务描述}`，且二者 `prompt_hint` 不同

---

## PR5 — 引用（R4）

- [ ] 56. 新建 `quote-store.ts`
  - 位置：`components/ship-attack/quote/quote-store.ts`
  - Zustand：`drafts: Record<sessionId, QuoteRef[]>`、`add/remove/clear`
  - QuoteRef 类型同时 export
  - _依赖：无_

- [ ] 57. 单测 `quote-store.test.ts`
  - add/remove/clear
  - _依赖：56_

- [ ] 58. 新建 `QuoteButton.tsx`
  - 位置：`quote/QuoteButton.tsx`
  - 实现见 design.md § 4.6
  - 可见性门控：`steps.some(s => s.status === "in_progress")` 为真 `return null`
  - content_snapshot 来源：
    - `whole_card`：`queryClient.getQueryData(["step-summary", sessionId, stepNumber])`
    - `key_outputs`：`useOutputFiles()` 的 `files[]` → `files.map(f => '- ' + f.fileName).join('\n')`
  - _依赖：56_

- [ ] 59. 新建 `QuoteChip.tsx`
  - 位置：`quote/QuoteChip.tsx`
  - Props：`quote, onRemove`
  - 显示 `步骤{N} · {sectionLabel}` + X 按钮
  - _依赖：56_

- [ ] 60. 新建 `QuoteChipList.tsx`
  - 位置：`quote/QuoteChipList.tsx`
  - Props：`sessionId`
  - 读 store 渲染 chip 列表
  - _依赖：59_

- [ ] 61. `LeftPanel` 传 `QuoteChipList` 给 ChatInput
  - `ChatInput` 的 `slotAboveTextarea` prop
  - _依赖：35、60_

- [ ] 62. `FullscreenChatView` 同样传
  - _依赖：35、45、60_

- [ ] 63. 卡片头挂引用按钮
  - `center/StageCard.tsx` 标题行右侧加 `<QuoteButton section="whole_card" ... />`
  - _依赖：58_

- [ ] 64. 关键输出块挂引用按钮
  - `center/StageCard.tsx` 关键输出区加 `<QuoteButton section="key_outputs" ... />`
  - _依赖：58_

- [ ] 65. 单测 `QuoteButton.test.tsx`
  - in_progress 时 null；全 done 时 render；点击调 add
  - _依赖：58_

- [ ] 66. 手工验证 PR5
  - 跑完 skill → 两处引用按钮出现
  - 运行中按钮不显示
  - 点击 → chip 进输入框；可移除
  - _依赖：以上全部_

### 可测校验

- Store 行为校验：
  - 运行 `cd web && pnpm test -- --run quote-store.test.ts QuoteButton.test.tsx`
  - 预期：`add/remove/clear`、可见性门控、点击入草稿全部通过
- 结构化来源校验：
  - 点击“卡片头引用”与“关键输出引用”各一次
  - 预期：生成的 chip 文本分别对应 `summary.md` 内容和文件清单，不包含按钮文案或 DOM 杂质
- 运行期门控校验：
  - 在任一步骤 `in_progress` 时查看卡片
  - 预期：引用按钮完全不显示
- 双视图一致性校验：
  - 在三栏添加 chip 后切到全屏
  - 预期：全屏输入框上方显示同一批 chip，移除操作双向同步

---

## PR6 — What-if 重跑

### HistoryStore 协议扩展

- [ ] 67. `HistoryStore` protocol 加 `mark_deprecated`
  - 文件：`core/src/blade_agent/core/protocols/history.py:18-43`
  - 签名：`def mark_deprecated(self, session_id: str, entry_ids: Sequence[str], reason: str) -> None`
  - _依赖：无_

- [ ] 68. `JsonlHistoryStore.mark_deprecated` 实现
  - 文件：`host/src/blade_agent/host/sessions/history.py`
  - Append `{"type": "mark_deprecated", entry_ids: [...], reason: "whatif_rerun"}` event
  - 读取时扫 events 得到作废 id 集合
  - _依赖：67_

- [ ] 69. `ContextBuilder` 读作废集合
  - `host/src/blade_agent/host/sessions/context.py:20` 附近
  - 拼 prompt 时对作废 entry 的文本 prepend `[已作废 · whatif 重跑] `
  - _依赖：68_

- [ ] 70. 单测 `test_history_mark_deprecated.py`
  - mark_deprecated 后 entry 标记生效；ContextBuilder 加前缀；未标记不受影响
  - _依赖：68、69_

### WhatIfRerunService

- [ ] 71. 新建 `whatif_rerun.py` 骨架
  - 位置：`host/src/blade_agent/host/orchestrator/whatif_rerun.py`
  - `class WhatIfRerunService(orchestrator, task_store, history_store, workspace_root)`
  - `async def start(*, session_id, from_step, quotes, user_text, deprecate_entry_ids) -> ChatResult`
  - _依赖：无_

- [x] 72. `_reset_tasks(session_id, from_step)` — **不实现**
  - 原计划：直接改 plan.yaml 里 step≥from_step 的 task 状态为 pending 并 emit
    `task:updated` 事件
  - 放弃理由：task 状态实际持久化在 history 里的 plan.yaml entry，更新入口在
    `PlanProgressTracker`（`host/orchestrator/plan_progress.py`）。手动重置这层状
    态需要重写 plan.yaml + 发事件，会在 "agent 重跑过程中自然更新" 和 "人为
    预置 pending" 之间产生语义冲突；同时"让 agent 重跑时自己把每个 step 状态
    改回 in_progress / done" 本来就是 plan_progress 的现有行为
  - 替代方案：前端 `useShipAttackStore.rerunningSteps`（T80）做本地"重跑中"
    视觉态标记，收到第一个 `task:updated(in_progress)` 时清除（T83）。对用户
    的体验完全一致（step 变黄"重跑中"→ 变蓝"进行中"→ 变绿"已完成"），但后
    端完全不用动 plan.yaml
  - _依赖：71_

- [ ] 73. `_mark_history_deprecated(session_id, entry_ids)`
  - 直接调 `self._history_store.mark_deprecated(session_id, entry_ids, "whatif_rerun")`
  - **不在后端推导 entry_ids**，id 列表由前端传入
  - 按 session 范围校验：id 必须属于该 session，否则拒绝
  - _依赖：68、71_

- [ ] 74. `_rename_step_dirs_deprecated(session_id, from_step)`
  - 扫 `session_workspace/step{N}_*/`（N ≥ from_step）
  - `os.rename` 改名为 `step{N}_*.deprecated_{int(time.time())}/`
  - _依赖：71_

- [ ] 75. `_compose_whatif_prompt(from_step, quotes, user_text)`
  - 格式见 design.md § 3.3
  - 顶部防回退提示 + 引用块 + 用户文本
  - _依赖：71_

- [ ] 76. `start()` 编排四步 + 调 `orchestrator.chat()`
  - `ChatRequest(session_id, message=prompt)`（注意：`chat()` 不是 `run()`）
  - _依赖：72-75_

- [ ] 77. 单测 `test_whatif_rerun.py`
  - 10 task，from_step=3 → task[3..10] pending，[1..2] 不变
  - 按给定 deprecate_entry_ids 调 mark_deprecated（mock 验证）
  - step 目录被改名（tempdir 文件系统断言）
  - prompt 含"不要复用旧结论"
  - 不属于本 session 的 entry_id → 拒绝
  - _依赖：72-76_

### Socket 协议

- [ ] 78. `socket.send` 签名扩展
  - 文件：`web/packages/core/src/api/socket.ts`
  - 第四参数新增 `extras?: { whatif?: { from_step, quotes, deprecate_entry_ids } }`
  - _依赖：无_

- [ ] 79. server socket handler 分派
  - 文件：`server/src/blade_agent/server/socketio_handlers.py`（grep `chat:send` 确认为该文件）
  - `chat:send` payload 含 `whatif` → `WhatIfRerunService.start(...)`
  - 无 → 走原 `orchestrator.chat(...)`
  - _依赖：76、78_

### 前端发送侧

- [ ] 80. `useShipAttackStore` 加 `rerunningSteps`
  - `rerunningSteps: Set<number>`
  - `markRerunning(from, to)` / `clearRerunning(n)`
  - _依赖：无_

- [ ] 81. 新建 `use-deprecate-entry-ids.ts`
  - 位置：`components/ship-attack/hooks/use-deprecate-entry-ids.ts`
  - export `deriveDeprecateEntryIds(stepRanges, messages, fromStep): string[]`
  - 算法见 design.md § 4.7（**按 step 区间精确筛选**，非时间尾段一刀切）：
    1. 对 stepRanges 按 startIndex 升序排序
    2. 遍历每段 range；若 `range.stepNumber >= fromStep`，则收集 `[range.startIndex, next.startIndex)` 区间内所有消息 id
    3. 不属于任何 step 区间的消息（闲聊追问、前次 whatif 的元消息）不被收集
  - 注意字段名 `entry_id` 不是 `id`
  - _依赖：无_

- [ ] 82. `useShipAttackSend` 识别 chip 走 whatif
  - 读 `useQuoteDraftStore.getState().drafts[sessionId]`
  - 非空：
    - `from_step = min(quotes.step_number)`
    - 调 `deriveDeprecateEntryIds(stepRanges, messages, from_step)` 拿 ids
    - `markRerunning(from_step, lastStep)`
    - 走 whatif payload
    - 发送后 `clear(sessionId)`
  - 空：走原路径
  - _依赖：56、78、80、81_

- [ ] 83. 监听 `task_update(in_progress)` 清除 rerunningSteps
  - 接 task update 事件的地方（`useRuntimeStore` 或类似）
  - 对 rerunningSteps 中的 step 收到第一个 in_progress 时 `clearRerunning(n)`
  - _依赖：80_

- [ ] 84. `StepPill` 接 rerunning prop 渲染黄色"重跑中"
  - 已在 task 25 中预留 prop；这里在 `StageStepBar` / `StageStepBarCompact` 读 `rerunningSteps.has(n)` 传入
  - _依赖：25、80_

### 测试与验收

- [ ] 85. 单测 `use-deprecate-entry-ids.test.ts`
  - **基础切段**：stepRanges=[{3, 10}, {4, 15}]，messages 长度 20，fromStep=3 → 返回 messages[10..19] 的 id（区间 [10,15) + [15,20)）
  - **部分作废**：stepRanges=[{1, 0}, {2, 5}, {3, 10}, {4, 15}]，fromStep=3 → 仅收集 [10,15) + [15,20)，不影响 step 1、2 的消息
  - **不存在的 fromStep**：fromStep=5 → 返回 []
  - **关键回归（精确区间）**：stepRanges=[{3, 10}, {4, 15}]，messages 长度 30（即末尾有 10 条闲聊追问，不属于任何 step）；fromStep=3 → **只收集 [10, 20)**（step 3/4 区间），**messages[20..29] 的闲聊/后续追问不应被误伤**
  - **多次 whatif 场景**：stepRanges 含 {3, 10}, {4, 15}, {3, 25}, {4, 28}（第二次 whatif 后 step 3/4 重新出现在更后位置）；fromStep=3 → 两次出现的 step 3/4 区间都被收集，之间不属于 step 的消息不被收集
  - 未命中任何 step 的空 stepRanges → []
  - _依赖：81_

- [ ] 86. 单测：whatif 发送分支
  - drafts 空 → 普通 send
  - drafts 含 quote → whatif payload，from_step=min，deprecate_entry_ids 非空
  - _依赖：82_

- [ ] 87. 流式/历史一致性验证
  - 手动：触发 whatif → 等完成 → 刷新页面走 REST 历史加载
  - 比对 `StageStepBar` 最终状态
  - deprecated 标记在历史回放时正确复原
  - _依赖：以上全部_

- [ ] 88. 手工端到端验证
  - 跑完 skill → 引用 step3 核心数据 + 问"载弹 48→480 呢"
  - 观察：step3-9 变黄重跑中；step 目录改名 `.deprecated_*`；LLM 上下文含 `[已作废...]` 前缀
  - 新生成的 step4 核心数据.json 基于新假设（480）而非旧值（48）
  - _依赖：以上全部_

### 可测校验

- 历史标记校验：
  - 运行 `uv run pytest tests/test_history_mark_deprecated.py tests/test_whatif_rerun.py`
  - 预期：`mark_deprecated` 事件追加、上下文前缀、生效范围校验全部通过
- 前端区间算法校验：
  - 运行 `cd web && pnpm test -- --run use-deprecate-entry-ids.test.ts`
  - 预期：只收集 step 区间内消息，不误伤闲聊、后续追问、或跨轮 what-if 的非 step 消息
- 文件系统校验：
  - 触发一次 what-if 后检查 session workspace
  - 预期：`step{N}_xxx/` 被重命名为 `.deprecated_{timestamp}`，旧目录不再被当前成果视图识别
- 行为正确性校验：
  - 用可对比的数值假设变更触发重跑
  - 预期：后续 step 产出基于新假设重算，而不是复用旧结果；进度条经历“重跑中”到完成的完整状态转换

---

## PR7 — 附件预览（共享组件改造）

- [ ] 89. 把 `ImageLightbox` 移到共享位置
  - 从 `web/apps/web/src/components/ship-attack/right/ImageLightbox.tsx`
  - 移到 `web/packages/core/src/components/chat/ImageLightbox.tsx`
  - 更新 ship-attack 内原 import 路径
  - _依赖：无_

- [ ] 90. `UserMessageBubble` 的 `<img>` 块包点击
  - 文件：`web/packages/core/src/components/chat/UserMessageBubble.tsx:74`
  - `<img>` 外包一层 `<button onClick={() => openImageLightbox(url)}>`
  - 保持图片视觉样式不变
  - _依赖：89_

- [x] 91. `MessageFileAttachmentList` 改成按钮（部分完成）
  - 组件侧：加可选 `onPreview?: (file) => void`，传入时 pill 渲染为 `<button>`；
    不传时保持 `<div>` 静态 pill，向后兼容
  - UserMessageBubble 侧**暂未传 onPreview**：`FileContentPart` 只有 `{name, data}`，
    `data` 的语义不稳定（既可能是 base64 data URL 也可能是上传后路径），本 PR
    无法在没有 URL 语义明确化的情况下正确分派预览。R6.2 的附件预览路径通过
    `TextAttachmentPills`（T93）覆盖：那条路径 `ParsedTextAttachment.uploadedPath`
    是明确的 session 相对路径
  - 如果未来扩展 FileContentPart schema（带 URL 或明确 MIME），可以在 UserMessageBubble
    里 append `onPreview={(file) => openFilePreview(file)}`，零改动即生效
  - _依赖：89_

- [ ] 92. 新建扩展名分派工具函数
  - 位置：`web/packages/core/src/lib/preview-dispatch.ts`（或现有 utils 文件）
  - `IMAGE_EXTS` 常量：静态图（png/jpg/jpeg/bmp/svg/heic/avif）+ 动图（gif/webp/apng）
  - `TEXT_EXTS` 常量：md/json/txt/yaml/yml
  - `dispatchPreview(filename, url)`：图片 → ImageLightbox；文本 → FilePreviewDialog text 模式；其他 → 默认模式
  - _依赖：89_

- [ ] 93. `TextAttachmentPills` 改造
  - 文件：`web/packages/core/src/components/chat/TextAttachmentPills.tsx`
  - 同 91 的改法
  - _依赖：92_

- [ ] 94. 单测 `preview-dispatch.test.ts`
  - 各扩展名分派正确
  - 动图（gif/webp/apng）走 lightbox
  - 未知扩展名走默认
  - _依赖：92_

- [ ] 95. 手工验证 PR7
  - ship-attack 上传 png/gif/webp/md/json → 点击各自预览
  - Home / ChatDev 同样操作生效（共享组件改造）
  - 用户消息里直接渲染的图片（UserMessageBubble `<img>` 块）点击也能 lightbox
  - 动图（gif/webp/apng）在 lightbox 里自动播放
  - _依赖：以上全部_

### 可测校验

- 分派逻辑校验：
  - 运行 `cd web && pnpm test -- --run preview-dispatch.test.ts`
  - 预期：静态图、动图、文本文件、未知扩展名分别落到正确预览分支
- 共享组件回归校验：
  - 在 Home、ChatDev、Ship-attack 三个入口各发送一条带附件消息
  - 预期：都能点击附件 pill 进入预览，无样式回退或点击失效
- 图片直显校验：
  - 发送一张直接显示为 `<img>` 的用户图片
  - 预期：点击图片本体即可打开 lightbox
- 动图播放校验：
  - 发送 `.gif` 或 `.webp` 动图
  - 预期：在 lightbox 中浏览器原生自动播放，不退化为静态首帧

---

## 总任务数 95

## 并行开发建议

- **开发者 A**：PR1 → PR2 → PR5 → PR6
- **开发者 B**：PR3 → PR4 → PR7

PR5 依赖 PR2（manifest + 进度条）和 PR3（slotAboveTextarea），等两者 merge 后开始。
PR6 是最重的 PR，留到 PR5 稳定后启动。
PR7 独立于主链路，可任何时候插入。

## 不在本次范围

- **查看作废旧方案的专门 UI**（R5.10 已降级为本期不提供入口；留后续版本）
- 多方案并行的横向对比视图
- 引用文本片段选区（只卡片头 / 关键输出两块）
- 视频文件预览（只做动图，视频留后续）
- Skill 未声明 stages 时的降级 UI 优化（保留 HorizontalStepBar 即可）
- 一个 session 绑定多 skill 的建模（当前阶段 session = 单 skill）
