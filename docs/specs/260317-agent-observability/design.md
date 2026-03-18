# 技术设计：智能体可观测性增强

## 架构概览

### 问题 1：LLM input 为空
当前 `langfuse.ts` 在 `before_provider_request` 事件中用 `extractInput()` 尝试提取 messages，但 payload 结构与预期不匹配。pi-mono 提供了 `context` 事件，携带完整的 `messages` 数组。

**修复方案**：改用 `context` 事件捕获发送给 LLM 的 messages 数组，存入 `pendingGeneration.input`。

### 问题 2：Langfuse trace 树结构
当前每个 agent 创建独立的 trace，用 `metadata.parentTraceId` 关联。但 Langfuse 不会自动将这些 trace 嵌套展示。

**修复方案**：
- 每个 `AgentManager` 实例共享一个 session ID
- 根智能体创建顶层 trace
- 子智能体不创建独立 trace，而是在父 trace 下创建 span（通过传递 `parentObservationId`）
- 子智能体的 LLM generation 和 tool span 嵌套在子智能体的 span 下

### 问题 3：强制 spawn 子智能体
当前系统提示词建议但不强制 spawn。

**修复方案**：在 ROOT_AGENT_PROMPT 中增加明确的指令，要求对多阶段任务的每个主要阶段必须 spawn 子智能体。

## 修改文件清单

1. `pi-prototype/src/langfuse.ts` — 重构 trace 结构，修复 input 捕获
2. `pi-prototype/src/agent-manager.ts` — 传递 session ID 和 parent observation ID
3. `pi-prototype/src/prompts.ts` — 强化 spawn 指令
4. `pi-prototype/src/types.ts` — 更新类型定义

## Langfuse 数据模型

```
Session (per AgentManager instance)
└── Trace (root agent)
    ├── Generation (llm-call-1): input=messages[], output=response
    ├── Span (tool:search_skills)
    ├── Generation (llm-call-2)
    ├── Span (spawn:child_01_xxx)
    │   ├── Generation (child-llm-1): input=messages[], output=response
    │   ├── Span (tool:write)
    │   └── Generation (child-llm-2)
    ├── Span (spawn:child_02_xxx)
    │   └── ...
    └── Generation (llm-call-N): final summary
```
