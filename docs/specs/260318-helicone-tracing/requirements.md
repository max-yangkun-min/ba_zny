# 需求文档

## 简介

将 pi-prototype 的可观测性方案从 Langfuse SDK 迁移到 Helicone，通过 HTTP headers 实现请求级别的层级化追踪。Helicone 作为 LLM 代理层（proxy），通过 `Helicone-Session-Path` header 的斜杠分隔路径表达智能体调用栈，比 Langfuse 的 trace/span/generation 嵌套模型更简单直接。

## 需求

### 需求 1 - 完全移除 Langfuse

**用户故事：** 作为开发者，我想要移除 Langfuse SDK 依赖，以便减少代码复杂度和依赖数量。

#### 验收标准

1. `langfuse.ts` 文件被删除
2. `langfuse` npm 依赖从 `package.json` 中移除
3. 所有对 Langfuse 相关函数的引用（`initLangfuseTrace`、`registerChildAgentSpan`、`unregisterChildAgentSpan`、`createLangfuseExtension`、`flushLangfuse`、`generateTraceId`）从 `agent-manager.ts` 和其他文件中移除
4. `AgentInfo.langfuseTraceId` 字段被移除或替换为 Helicone 相关标识
5. TypeScript 编译零错误

### 需求 2 - Helicone 代理集成

**用户故事：** 作为开发者，我想要通过 Helicone 代理发送所有 LLM 请求，以便自动获得请求级别的可观测性。

#### 验收标准

1. LLM 请求通过 Helicone 的 OpenRouter 代理 URL（`https://openrouter.helicone.ai/api/v1`）发送
2. 每个请求携带 `Helicone-Auth: Bearer <HELICONE_API_KEY>` 认证头
3. 环境变量 `HELICONE_API_KEY` 用于配置认证
4. 当 `HELICONE_API_KEY` 未配置时，退回到直接使用 OpenRouter（不经过 Helicone 代理），不报错

### 需求 3 - 层级化 Session 追踪

**用户故事：** 作为开发者，我想要在 Helicone 控制台中看到完整的智能体调用栈，包括根智能体的规划决策、子智能体的 spawn、每个 turn 的 LLM 调用，以便排查多智能体协作中的问题。

#### 验收标准

1. 每个 `AgentManager` 实例对应一个 `Helicone-Session-Id`，所有该实例下的 LLM 请求共享相同的 session ID
2. 每个 LLM 请求携带 `Helicone-Session-Name` header，内容为可读的会话名称
3. 每个 LLM 请求携带 `Helicone-Session-Path` header，路径结构沿用 Python core 的模式：
   - 根智能体：`/interact-{n}:{label}/agent:root/turn-{t}`
   - 子智能体：`/interact-{n}:{label}/agent:{childId}/turn-{t}`
   - 其中 `{n}` 为交互计数器，`{label}` 为用户消息前 30 字符，`{t}` 为 turn 计数器
4. 在 Helicone 控制台中，同一 session 的请求按路径自动形成树状结构
5. Tool 调用（如 `spawn_agent`）的路径层级能清晰反映智能体之间的父子关系
