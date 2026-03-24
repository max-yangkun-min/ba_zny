# 技术方案审查

## 1. 遗漏的 edge cases

### EC-1 [高] 旧规划会话续跑路径未定义

- 设计在 [design.md#L61](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/docs/specs/260324-single-plan/design.md#L61) 和 [design.md#L75](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/docs/specs/260324-single-plan/design.md#L75) 明确要求移除 `plans` 校验与 `exit_planning_mode()` 内的转换逻辑。
- 但当前实现仍依赖 [engine.py#L276](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/core/src/blade_agent/core/engine.py#L276) 到 [engine.py#L307](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/core/src/blade_agent/core/engine.py#L307) 在退出规划模式时把旧双方案 `PLAN.yaml` 改写为单方案。
- 如果发布时存在“已经在 planning mode 中、工作区里还保留旧 `plans:` 格式”的会话，用户手动 `/endplan` 或 Web 切回执行模式都会直接命中这个路径。方案没有定义这类会话是迁移、拒绝、还是容错读取。

### EC-2 [中] `parsePlanTree()` 解析失败后的 Phase 3 降级行为未定义

- 设计只在 [design.md#L94](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/docs/specs/260324-single-plan/design.md#L94) 到 [design.md#L107](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/docs/specs/260324-single-plan/design.md#L107) 讨论返回类型替换，没有定义“有 plan 文本但解析失败”时 UI 应如何表现。
- 当前前端在 [PlanVisualization.tsx#L29](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/web/packages/core/src/components/plan/PlanVisualization.tsx#L29) 到 [PlanVisualization.tsx#L33](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/web/packages/core/src/components/plan/PlanVisualization.tsx#L33) 以及 [PlanSummaryCard.tsx#L177](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/web/packages/core/src/components/plan/PlanSummaryCard.tsx#L177) 到 [PlanSummaryCard.tsx#L196](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/web/packages/core/src/components/plan/PlanSummaryCard.tsx#L196) 把 `hasPlanContent` 当作 Phase 3 已完成。
- 一旦历史消息里仍是旧 `plans:` 格式，或前后端解析规则再次出现偏差，右侧面板会落到“计划解析中...”占位，摘要卡片却仍显示“已生成”，这个边界行为当前方案没有覆盖。

### EC-3 [中] `objective` 的展示契约没有保留说明

- 当前解析器在 [parse-plan-tree.ts#L78](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/web/packages/core/src/components/plan/parse-plan-tree.ts#L78) 把 `objective` 折叠进 `notes`，因此 `PlanTree` 的说明区会稳定显示目标。
- 设计在 [design.md#L88](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/docs/specs/260324-single-plan/design.md#L88) 到 [design.md#L96](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/docs/specs/260324-single-plan/design.md#L96) 只说把 `variants` 改成 `root + notes`，但没有明确 `objective` 是否继续并入 `notes`，还是单独建字段。
- 如果实现时只保留 YAML 原生 `notes`，会出现计划目标在 UI 中静默消失的回归。

## 2. 架构设计问题

### AD-1 [阻塞] `_format_plan_parse_feedback()` 未纳入改造，模型反馈仍保留旧 schema

- 设计把 [tools.py](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/core/src/blade_agent/core/executor/tools.py) 的改动范围描述为“提示词 + `_extract_plan_options()` + `ExitPlanMode` 返回值”([design.md#L15](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/docs/specs/260324-single-plan/design.md#L15), [design.md#L81](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/docs/specs/260324-single-plan/design.md#L81))，但漏掉了写入成功后的反馈路径。
- 当前 [tools.py#L828](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/core/src/blade_agent/core/executor/tools.py#L828) 到 [tools.py#L863](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/core/src/blade_agent/core/executor/tools.py#L863) 仍然告诉模型“顶层必须包含非空 steps，或包含带非空 steps 的 plans 列表”。
- 如果只改主提示词、不改这段反馈，模型会在“系统要求单方案”和“工具反馈仍认可 `plans`”之间收到自相矛盾的指导，容易继续产出旧格式。

### AD-2 [高] 方案继续让前后端各自维护一份 PLAN schema，缺少统一归一化边界

- 当前后端用 [tasks.py](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/core/src/blade_agent/core/executor/tasks.py) 做校验与步骤提取，前端再在 [parse-plan-tree.ts](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/web/packages/core/src/components/plan/parse-plan-tree.ts) 独立重写一份类型判断。
- 同时，前端数据源不是后端的结构化计划对象，而是从 [parse-plan-messages.ts#L92](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/web/packages/core/src/components/plan/parse-plan-messages.ts#L92) 到 [parse-plan-messages.ts#L135](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/web/packages/core/src/components/plan/parse-plan-messages.ts#L135) 直接重新解析历史消息里的原始 YAML。
- 单方案改造仍然沿用这套“双解析器 + 原始 YAML 直传”的结构，意味着下一次 schema 微调还会再复制一轮同步成本。这个设计缺口正是旧历史兼容和 Phase 3 解析失败问题的根因。

### AD-3 [中] 文件影响面盘点明显不足

- 设计在 [design.md#L9](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/docs/specs/260324-single-plan/design.md#L9) 到 [design.md#L38](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/docs/specs/260324-single-plan/design.md#L38) 把主要改动面收敛为 7 个代码文件 + 1 个测试文件，但当前直接依赖 `variants` / `PlanVariant` 的代码还包括：
- [PlanVisualization.tsx](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/web/packages/core/src/components/plan/PlanVisualization.tsx)
- [PlanSummaryCard.tsx](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/web/packages/core/src/components/plan/PlanSummaryCard.tsx)
- [MessageList.tsx#L205](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/web/packages/core/src/components/chat/MessageList.tsx#L205)
- [index.ts#L6](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/web/packages/core/src/components/plan/index.ts#L6)
- 如果实施时真的按设计文件清单逐个改，前端不会只是“清理 variant 选择器”，而是会留下编译错误和状态判断遗漏。

## 3. 潜在兼容性风险

### CR-1 [高] 历史会话回放会丢失旧双方案计划的可视化能力

- 当前前端回放规划阶段时，不读取工作区当前 `PLAN.yaml`，而是优先读取历史消息中的 `Write` 参数和 `ExitPlanMode` 结果 ([parse-plan-messages.ts#L92](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/web/packages/core/src/components/plan/parse-plan-messages.ts#L92) 到 [parse-plan-messages.ts#L132](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/web/packages/core/src/components/plan/parse-plan-messages.ts#L132))。
- 这意味着即使后端在磁盘上完成迁移，已经持久化到会话日志中的旧 `plans:` YAML 仍然不会被修复。
- 设计如果直接删除前后端对旧格式的读取能力，刷新页面后的历史渲染会比流式当场看到的内容更差，违反项目里“流式/历史一致性”的约束。

### CR-2 [中] `@agent/core/plan` 的导出面会发生 breaking change

- 当前 [index.ts#L6](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/web/packages/core/src/components/plan/index.ts#L6) 公开导出了 `PlanVariant`。
- 设计虽然计划删除该类型，但没有说明是同步移除导出、保留兼容别名，还是分阶段废弃。
- 对 monorepo 内其他 app 或未来外部消费者而言，这属于包级 API 变更，不只是内部重构。

### CR-3 [中] 测试策略没有覆盖跨通道兼容性和前端回归面

- 设计在 [design.md#L109](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/docs/specs/260324-single-plan/design.md#L109) 到 [design.md#L114](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/floofy-finding-fiddle/docs/specs/260324-single-plan/design.md#L114) 只计划更新一个 Python 测试并手动看 `PlanTree` 布局。
- 但这次改动实际同时触达：
- 后端 schema 校验
- `ExitPlanMode` 工具结果
- 历史消息解析
- 摘要卡片状态机
- 右侧规划面板 Phase 3 渲染
- 缺少至少以下自动化覆盖时，兼容性风险仍然很高：
- 单方案历史消息回放
- 旧双方案历史消息的迁移/降级表现
- `parsePlanTree()` 失败时摘要卡片和右侧面板的一致性
