# 需求文档

## 简介

增强 Pi Prototype 的多智能体可观测性：(1) 确保根智能体在执行复杂任务时强制 spawn 子智能体，而非自己包揽；(2) 修复 Langfuse 集成，使每个 session 形成完整的 trace 树（包含 LLM request/response、tool call、子智能体嵌套），便于调试和分析。

## 需求

### 需求 1 - 强制子智能体派发

**用户故事：** 作为筹划人员，我想要根智能体将各阶段任务 spawn 给子智能体执行，以便看到完整的智能体调用栈，而不是根智能体自己完成所有工作。

#### 验收标准

1. 当根智能体收到多阶段筹划任务时，系统提示词应该引导根智能体对每个主要阶段使用 `spawn_agent` 派发子智能体
2. 子智能体应该在自己的工作目录中产出 progress.md / result.md 等协作文件
3. 如果子智能体的技能树中包含子技能引用，子智能体应该能递归 spawn 孙智能体（但不强制，由子智能体自行判断）

### 需求 2 - Langfuse trace 树结构

**用户故事：** 作为开发者，我想要在 Langfuse 中看到完整的智能体调用栈，以便排查每一层智能体的 LLM 调用和工具使用。

#### 验收标准

1. 每个 `AgentManager` 实例的生命周期应该对应一个 Langfuse session
2. 根智能体应该作为顶层 trace，每次 LLM 调用作为 trace 下的 generation
3. 子智能体应该作为根 trace 下的嵌套 span，子智能体内的 LLM 调用和工具调用嵌套在该 span 下
4. 孙智能体应该进一步嵌套在子智能体的 span 下，形成树状结构
5. Langfuse 中的 trace 树应该直观展示：用户发言 → 根智能体思考 → spawn 子智能体 → 子智能体 LLM 调用 → 子智能体工具调用 → 子智能体完成

### 需求 3 - LLM generation 记录完整的 request 和 response

**用户故事：** 作为开发者，我想要每个 LLM generation 记录完整的 request input 和 response output，以便排查模型行为异常。

#### 验收标准

1. 每个 generation 的 input 字段应该包含发送给 LLM 的 messages 数组（至少包含 system prompt + 最近的 user/assistant messages）
2. 每个 generation 的 output 字段应该包含 LLM 返回的完整内容（含 text、tool_call、thinking 等 block）
3. 每个 generation 应该记录 model ID、token usage（input/output/total）
4. 当前 input 为空数组 `[]` 的问题必须修复
