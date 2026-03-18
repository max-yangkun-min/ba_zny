# 技术设计

## 架构概览

本次改动集中在 pi-prototype 的智能体 prompt 构造链路上，涉及两个文件：

```
prompts.ts          ──→ 生成 system prompt 模板 + user message 模板
agent-manager.ts    ──→ 组装并传入 DefaultResourceLoader
```

### 当前问题

子智能体发给 LLM 的 system prompt（developer message）包含三块不该存在的内容：

1. **AGENTS.md 注入**：`DefaultResourceLoader` 从 `cwd` 向上遍历目录树，找到项目根目录的 AGENTS.md 并追加到 system prompt 末尾的 `# Project Context` 段落
2. **Skill 全文嵌入**：`makeChildAgentPrompt()` 将整个 SKILL.md 内容放入 `## 技能参考` 段落
3. **任务描述重复**：同一段任务描述同时出现在 system prompt 的 `## 你的任务` 和 user message 中

### 设计方案

#### 1. 禁止 AGENTS.md 注入

`DefaultResourceLoader` 提供 `agentsFilesOverride` 选项，接受一个函数 `(base) => { agentsFiles: [] }`。在 `#createAgentRecord()`（根智能体和子智能体共享的创建路径）中设置此选项，返回空数组。

#### 2. Skill 内容移至 user message

- 从 `makeChildAgentPrompt()` 中移除 `task` 和 `skillContent` 参数，只保留 `workDir`
- 新增 `makeChildAgentUserMessage(task, skillContent)` 函数，将任务描述和 skill 内容拼接为一条 user message
- skill 内容用 `<system-reminder>` 标签包裹，前缀"用户要求你使用如下技能来完成以上任务"
- skill 为空时不添加 system-reminder 段落

#### 3. 任务描述只保留在 user message

- `makeChildAgentPrompt()` 不再接收 `task` 参数，system prompt 只包含角色定位 + Working Directory + Planning with Files + 执行规则
- 任务描述通过 `makeChildAgentUserMessage()` 放入 user message

### 影响范围

| 文件 | 改动 |
|------|------|
| `prompts.ts` | 新增 `makeChildAgentUserMessage()`，精简 `makeChildAgentPrompt()` 签名 |
| `agent-manager.ts` | 新增 import、修改 `createChildAgent()` 调用、`DefaultResourceLoader` 加 `agentsFilesOverride` |

### 不变的部分

- 根智能体的 `ROOT_AGENT_PROMPT` 内容不变
- 子智能体的 Planning with Files 和执行规则段落不变
- 工具集（tools）不变
- Extension 机制不变
