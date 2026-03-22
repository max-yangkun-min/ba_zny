# 需求文档

## 简介

将 Agent 工具从"技能执行器"重构为"通用子智能体生成器"。参数改为 `description`（必填摘要）+ `prompt`（必填任务）+ `skill_id`（可选推荐技能），事件系统从 `skill:*` 改为 `agent:*`。

## 需求

### 需求 1 - Agent 工具参数重构

**用户故事：** 作为 LLM，我想要通过自然语言 prompt 派生子智能体，以便不依赖特定 skill 也能完成复杂子任务

#### 验收标准

1. Agent 工具的 `description` 参数为必填 string，描述不超过 10 个字
2. Agent 工具的 `prompt` 参数为必填 string，包含子智能体要执行的任务描述
3. Agent 工具的 `skill_id` 参数为可选 string，指定推荐使用的技能
4. 当提供 `skill_id` 时，系统应该解析技能、加载 SKILL.md、连接 MCP 工具（与当前行为一致）
5. 当未提供 `skill_id` 时，系统应该跳过技能解析，子智能体仅使用通用工具运行

### 需求 2 - 子智能体工具集对齐父智能体

**用户故事：** 作为子智能体，我想要拥有与父智能体相同的工具能力（除 Agent 和 Task 管理），以便独立完成各种任务

#### 验收标准

1. 子智能体应该拥有父智能体的全部工具，排除 Agent、TaskCreate、TaskUpdate、TaskList、AskUserQuestion、BgTaskOutput、BgTaskStop
2. 子智能体应该包含 Bash、SearchSkills、GetSkillContent、ListSkillTools、RunSkillTool、Read、Write、Edit
3. 当提供 `skill_id` 时，子智能体应该额外获得该技能的 MCP 工具

### 需求 3 - 后台任务工具改名

**用户故事：** 作为 LLM，我想要通过工具名区分后台进程管理和任务规划，以便不混淆两类 Task 工具

#### 验收标准

1. `TaskOutput` 改名为 `BgTaskOutput`
2. `TaskStop` 改名为 `BgTaskStop`
3. 所有引用处（工具定义、builtin_tools 注册、实现函数）同步更新

### 需求 4 - 事件系统更名

**用户故事：** 作为前端/TUI 展示层，我想要收到语义准确的 `agent:start`/`agent:end` 事件，以便正确展示子智能体状态

#### 验收标准

1. Core 层事件从 `skill:start`/`skill:end` 改为 `agent:start`/`agent:end`
2. 事件 payload 应包含 `description` 字段，供 TUI/Web 显示
3. 事件 payload 中 `skill_id` 为可选字段（无技能时不包含或为空）
4. 事件 payload 中 `task` 字段改名为 `prompt`
5. TUI 层 (`app.py`) 监听新事件名并展示 `description`
6. Web 层 (`socket.ts`) 监听新事件名并更新类型定义
7. Pi-prototype bridge (`bridge.ts`) 更新事件映射
