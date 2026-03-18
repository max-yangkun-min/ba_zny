# 需求文档

## 简介

子智能体的 system prompt 存在内容臃肿和职责混乱的问题：项目级 AGENTS.md 被自动注入、skill 全文嵌入 system prompt、任务描述重复出现在 system prompt 和 user message 中。需要对子智能体的 prompt 结构进行清理和重组。

## 需求

### 需求 1 - 禁止所有智能体注入 AGENTS.md

**用户故事：** 作为系统开发者，我希望所有智能体（包括根智能体和子智能体）的 system prompt 都不包含项目级 AGENTS.md 内容，以便减少无关上下文对 token 的浪费和对智能体行为的干扰。

#### 验收标准

1. 当创建任何智能体时，system prompt 中不应包含 `# Project Context` 段落和 AGENTS.md 内容
2. 根智能体和子智能体均不注入 AGENTS.md
3. 实现方式：通过 DefaultResourceLoader 的 `agentsFilesOverride` 选项返回空结果

### 需求 2 - Skill 内容从 system prompt 移至 user message

**用户故事：** 作为系统开发者，我希望 skill 内容不直接嵌入 system prompt，而是通过 user message 中的 `<system-reminder>` 标签传递，以便 system prompt 保持精简且职责清晰。

#### 验收标准

1. 子智能体的 system prompt 中不再包含 `## 技能参考` 段落
2. Skill 内容应以 `<system-reminder>` 包裹，作为第一条 user message 的一部分发送
3. 当 skill 内容为空时，不发送 skill 相关的 system-reminder

### 需求 3 - 任务描述只保留在 user message 中

**用户故事：** 作为系统开发者，我希望任务描述只出现在 user message 中，system prompt 只包含角色定位和执行规则，以避免重复且职责分明。

#### 验收标准

1. 子智能体的 system prompt 中不再包含 `## 你的任务` 段落和具体任务描述
2. system prompt 仅保留：角色定位（"你是一个专注执行单一任务的子智能体"）、Working Directory、Planning with Files、执行规则
3. 任务描述完整保留在 user message 中

## 目标 Prompt 结构

### 子智能体 System Prompt（developer message）

```
你是一个专注执行单一任务的子智能体。

## Working Directory
你的工作目录是 {workDir}。
你必须将执行过程中的协作信息维护在该目录内，供父智能体直接读取。

## Planning with Files
你必须持续维护以下文件，不能省略：
... (现有完整内容保持不变) ...

## 执行规则
... (现有完整内容保持不变) ...
```

不包含：`## 你的任务`、`## 技能参考`、`# Project Context`

### 子智能体第一条 User Message

当有 skill 内容时：

```
{task}

<system-reminder>
用户要求你使用如下技能来完成以上任务。

{skillContent}
</system-reminder>
```

当 skill 内容为空时：

```
{task}
```

### 根智能体

- System Prompt：现有 `ROOT_AGENT_PROMPT` 不变，不被 DefaultResourceLoader 追加 AGENTS.md
- User Message：不变（用户输入的 prompt）
