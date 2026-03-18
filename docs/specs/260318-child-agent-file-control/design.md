# 技术设计

## 问题根因分析

### 实际日志分析

基于子智能体执行日志（Helicone session 数据）的逐 turn 分析：

| Turn | 行为 | 写了哪些文件 |
|------|------|------------|
| 1-3 | 创建 task_plan.md、progress.md、findings.md | 协作文件 |
| 4 | 写核心产出 artifacts/步骤1-态势分析报告.md (28KB) | 核心产出 |
| 5-6 | 更新 findings.md，写 result.md（**任务完成标志**） | 协作文件 |
| 7-9 | 更新 task_plan.md、progress.md 标记完成 | 协作文件 |
| **10-21** | **生成 SUMMARY.md、README.md、COMPLETION_REPORT.txt、HANDOVER.md、NOTICE.txt + 反复 bash 验证** | **违规文件** |
| 22 | 发表大段 markdown 总结 → end_turn | - |
| **23 (followUp)** | 收到 "请更新 progress.md" → 写 259 行巨型 progress.md | progress.md |
| 24-25 | bash 验证 + echo 展示 | - |
| **(手动停止)** | | |

### 根因判定

**主因：模型写完 result.md 后不终止**

模型在 turn 6 写完 result.md（任务完成标志）后，没有 end_turn，而是继续执行了 turn 7-22，生成了 5 个违规文件和大量无意义的 bash 验证命令。这是因为提示词中缺少：
1. 文件白名单约束 — 模型不知道哪些文件不该创建
2. 显式终止指令 — 模型不知道写完 result.md 后应该立即停止

**次因：progress_reminder followUp 贡献了 1 个额外 turn**

followUp 消息在 end_turn 后投递，触发 turn 23。由于没有去重机制，如果模型多轮未写 progress.md，消息会堆积。但在此案例中只触发了 1 次额外 turn（因为模型在 turn 2 就写了 progress.md，之后大部分 turn 也在更新它）。

**agent_end completion_reminder 未触发**（因为用户手动停止了 agent）。但如果 agent 正常结束，`ensureResultFile()` 已经兜底，不需要 agent_end 再拉回模型。

### 结论

- **提示词缺少文件约束和终止指令** — 这是主因，必须修复
- **turn_end progress_reminder** — 是 feature（监控子智能体进度），但需要去重和温和措辞
- **agent_end completion_reminder** — 是 bug（与 ensureResultFile 重复，拉回已结束的 agent），需删除

## 修复方案

### 修改 1：在子智能体提示词中添加文件约束和终止指令

**文件**：`pi-prototype/src/prompts.ts` — `makeChildAgentPrompt()` 的"执行规则"部分

**新增规则**：
1. **文件白名单**：工作目录根目录下只允许 task_plan.md、progress.md、findings.md、result.md、error.json 和 artifacts/
2. **禁止清单**：明确列出 README.md、SUMMARY.md、HANDOVER.md、COMPLETION_REPORT.txt、NOTICE.txt 等
3. **终止指令**：完成 artifacts 产出后，立即更新 progress.md 并写入 result.md，然后立刻结束
4. **写后禁止**：写入 result.md 之后，禁止再生成任何额外文档

### 修改 2：改进 progress_reminder（保留 feature，修复堆积问题）

**文件**：`pi-prototype/src/agent-manager.ts` — `createChildAgentExtension()`

**操作**：
- 改进 `turn_end` 事件处理器：
  1. **去重**：用 `reminderQueued` flag，一次只排队一个 followUp；模型写了 progress.md 后重置 flag
  2. **温和措辞**：用 `<system-reminder>` 包裹，内容明确说"如果 progress.md 已反映当前进度，请忽略此提醒"
- 改写 `agent_end` 事件处理器为 result 恢复机制：
  1. 检查 result.md 和 error.json 是否存在
  2. 若都不存在，发送一次温和的 followUp 提醒模型写入 result.md 后立即结束
  3. 使用 `<system-reminder>` 包裹，措辞明确要求"写入 result.md 然后结束"，避免诱导生成其他文件
  4. `ensureResultFile()` 仍作为最终兜底（若模型忽略 followUp）

**理由**：
- turn_end 去重确保最多触发 1 次额外 turn（而非 N 次）
- `<system-reminder>` + "可忽略"措辞让模型轻松跳过，不会因为被催促而凭空生成文件
- agent_end 恢复机制给模型一次机会生成结构化 result.md，而非直接降级为 ensureResultFile 的 placeholder
- 保留了父智能体监控子智能体进度的能力

### 关于工具层强制约束

仅靠提示词约束不够可靠（模型可能忽略）。后续可考虑在 write tool 的 hook 中拦截违规路径，但这需要 fork 上游库（pi-coding-agent），超出当前 issue 范围。记为 follow-up issue。

## 需要修改的文件清单

| 文件 | 修改内容 |
|------|----------|
| `pi-prototype/src/prompts.ts` | 在执行规则中添加文件白名单和终止指令 |
| `pi-prototype/src/agent-manager.ts` | 重写 `createChildAgentExtension()`：删除 agent_end，保留 turn_end 并加去重 + 温和消息 |

## 测试策略

1. **TypeScript 编译检查**：`pnpm build` 确保无类型错误
2. **实际运行验证**：启动一次子智能体任务，检查：
   - 工作目录中是否只有白名单文件
   - agent 写完 result.md 后是否立即停止
   - progress_reminder 是否最多触发 1 次

## 安全考虑

本次修改仅涉及子智能体的行为约束，不涉及认证、数据访问等安全敏感领域。
