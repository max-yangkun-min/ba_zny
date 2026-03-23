# 需求文档

## 简介

重构子智能体交互模型和技能系统。核心变更：子智能体获得与用户直接对话的能力、引入 FinishTask 工具作为子智能体的退出机制、统一技能类型（不再区分 command/skill）、移除 TaskManager 全部机制。本次仅涉及 Python 后端（core/tui/server），前端后续调整。

## 需求

### 需求 1 - 子智能体用户交互

**用户故事：** 作为智能体系统的用户，我希望子智能体能通过 AskUserQuestion 直接向我提问，以便在子任务执行过程中提供必要的决策和信息。

#### 验收标准

1. 子智能体的工具集应包含 AskUserQuestion
2. 子智能体通过 AskUserQuestion 发起的交互直接面向用户，父智能体不可见
3. 父智能体仅通过 FinishTask 返回的总结了解子智能体与用户的交互内容

### 需求 2 - FinishTask 工具

**用户故事：** 作为智能体系统的开发者，我希望子智能体必须调用 FinishTask 工具来结束任务，以便获得结构化的执行总结。

#### 验收标准

1. FinishTask 是子智能体的新增工具，调用后立即终止 agent_loop（类似 ExitPlanMode 的退出机制）
2. FinishTask 的总结内容应包含：总体结论、与用户的交互记录、调用过的工具列表
3. FinishTask 的提示词应参考上下文压缩（compaction）的结构化提示词风格，指导 LLM 生成高质量总结
4. FinishTask 的返回内容作为子智能体的最终输出，传递给父智能体
5. 子智能体的系统提示词应明确要求在完成任务后调用 FinishTask
6. 子智能体的 agent_loop 中，如果 LLM 仅输出文本而不调用任何工具，loop 应继续下一轮循环，而非退出。子智能体只能通过 FinishTask 工具退出

### 需求 3 - 统一技能类型

**用户故事：** 作为智能体系统的用户，我希望技能系统不再区分"原子技能"和"组合技能"，由智能体自主发现和分析技能的使用方式。

#### 验收标准

1. 删除 SkillType 枚举（ATOMIC/COMPOSITE）
2. 删除 SkillMeta 中的 type 字段和 context 字段
3. 删除技能发现中 COMMAND.md / commands/ 路径的特殊处理逻辑
4. SearchSkills 不再按类型分类返回结果，统一返回相关技能列表
5. 系统提示词中关于 context: fork 执行策略的指导应删除

### 需求 4 - 移除 TaskManager

**用户故事：** 作为智能体系统的开发者，我希望移除 TaskManager 全部机制，简化智能体架构。

#### 验收标准

1. 删除 TaskTracker 类及 Task 数据结构（tasks.py）
2. 删除 TaskCreate、TaskUpdate、TaskList 三个工具
3. 删除 Engine 层的 _task_trackers 字典及相关方法
4. 删除 agent_loop 中的 task reminder 机制
5. 删除系统提示词中所有 task 相关的指导内容
6. 删除 task 相关事件（task:created、task:updated）
7. Server 层的 task 路由（/api/tasks/*）应移除或标记为废弃
8. 确保删除后不产生导入错误或运行时异常
