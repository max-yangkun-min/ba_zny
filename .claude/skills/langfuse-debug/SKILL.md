---
name: langfuse-debug
description: >
  深度调试 blade-agent 在本地 Langfuse 中记录的完整运行链路。
  当用户提到 Langfuse、trace/session 排查、根/子智能体上下文分析、模型调用审计、
  提示词构造检查、compaction 效果验证、工具调用异常、LangChain 对接问题或
  "为什么智能体这么工作"时使用本技能。
  本技能不是"Langfuse 怎么启动"的入门文档，而是基于实际数据结构的逆向分析工具箱。
---

# Langfuse 深度调试

用本技能还原 `blade-agent` 一次完整运行中发生了什么：用户请求如何从根智能体进入 Langfuse，trace 如何组织根/子智能体、LLM generation、工具调用、compaction 历史，以及哪些上下文进入了模型、哪里开始偏离预期。

## 一、项目结构与数据流

### 1.1 核心文件速记

| 文件 | 职责 |
|------|------|
| `host/src/blade_agent/host/tracing/langfuse.py` | Langfuse provider，负责 trace/observation 的创建与更新 |
| `core/src/blade_agent/core/tracing.py` | TracingLLMClient，在 LLM 请求前后插入 tracing 回调 |
| `host/src/blade_agent/host/orchestrator/chat.py` | 根智能体入口，生成 `chat_run_id`，构建 trace headers |
| `host/src/blade_agent/host/_engine_helpers.py` | `spawn_fork_agent()`，子智能体派生，trace context 透传 |
| `host/src/blade_agent/host/tool_host/fork.py` | `fork:Agent` 工具定义，子智能体任务边界 |
| `host/src/blade_agent/host/sessions/compaction/` | 历史压缩/归档，影响 context 构造 |
| `host/src/blade_agent/host/execution/langchain_runner.py` | LangChain 工具执行，常见 schema 错误来源 |

### 1.2 Trace 数据流

```
用户请求
  → chat.py: chat_run_id + session_id 生成
    → tracing provider: create trace (name="chat")
      → root loop: loop_name="root"
        → llm request → generation (name="llm:root")
        → tool call → span (name="tool:<name>")
        → fork:Agent → spawn_fork_agent()
          → child loop: loop_name="agent:<hex8>"
            → child llm request → generation (name="llm:agent:<hex8>")
            → child tool calls → spans
            → child pause/resume → 状态切换
      → chat end → trace 关闭
```

**关键**：同一个 `trace_id` 下，根智能体和所有子智能体的 observations 混在一起。区分它们的唯一可靠方式是 `metadata.loop_name`。

---

## 二、Langfuse API 深入调用

### 2.1 环境配置

Langfuse 地址优先级：
1. 环境变量 `LANGFUSE_HOST` 或 `LANGFUSE_BASE_URL`
2. `.env` 文件中的同名变量
3. 用户提供的 URL

```bash
# 验证 CLI 可用
langfuse --env .env --host <langfuse_url> api __schema

# 或从用户贴的 URL 提取 host
# https://<host>/project/<projectId>/traces/<traceId>
```

### 2.2 API 踩坑（OSS 版本）

- **v2 observations API 404**：本地 OSS 版只支持 `legacy-observations-v1s list/get`，不要用 `observations`。
- **分页限制**：单页 `limit` 最大 100，必须分页遍历。
- **traces list 不完整**：`--fields core,observations,io,metrics` 只返回 observation id 列表，完整 input/output 需要再查 observations。
- **sessionId 不可靠**：trace 顶层 `sessionId` 经常为 `null`，排查用 trace `input.session_id`。
- **trace name 不区分角色**：`chat`、`turn:agent:*` 都可能包含 root 和多个 agent loop，必须以 `metadata.loop_name` 分组。

### 2.3 核心查询模式

```bash
# 1. 列出最近 trace，按复杂度排序
uv run python .claude/skills/langfuse-debug/scripts/langfuse_trace.py list --limit 100 --top 20

# 2. 按 Blade session id 查找
uv run python .claude/skills/langfuse-debug/scripts/langfuse_trace.py session <session_id> --limit 100

# 3. 查看单个 trace 的完整结构
uv run python .claude/skills/langfuse-debug/scripts/langfuse_trace.py trace <trace_id>

# 4. 审计上下文构造和膨胀
uv run python .claude/skills/langfuse-debug/scripts/langfuse_trace.py context <trace_id>
```

---

## 三、Trace 结构深度解析

### 3.1 Trace 顶层结构

```json
{
  "id": "trace-id",
  "name": "chat",
  "timestamp": "2025-...",
  "input": {
    "session_id": "actual-session-id",
    "chat_run_id": "actual-chat-run-id"
  },
  "metadata": {
    "status": "completed|failed|interrupted|paused",
    "model": "claude-sonnet-4-20250514",
    "mode": "executing"
  },
  "observations": [/* id 列表，非完整数据 */]
}
```

**排查要点**：
- `input.session_id` 才是真正的 Blade session id
- `input.chat_run_id` 是一次完整对话运行的唯一标识
- `metadata.status` 反映最终状态
- `metadata.model` 记录实际使用的模型

### 3.2 Observation 类型与层级

```
trace
├── span: "chat" (root)
│   ├── span: "turn:root" (metadata.loop_name="root")
│   │   ├── generation: "llm:root" (metadata.loop_name="root")
│   │   ├── span: "tool:Read" (metadata.loop_name="root")
│   │   ├── span: "tool:Agent" / "tool:fork:Agent" (metadata.loop_name="root")
│   │   └── generation: "llm:root" (第2次)
│   └── span: "turn:agent:abc12345" (metadata.loop_name="agent:abc12345")
│       ├── generation: "llm:agent:abc12345"
│       ├── span: "tool:Read"
│       └── generation: "llm:agent:abc12345"
```

**关键字段**：
- `type`: `GENERATION` (LLM 调用) / `SPAN` (工具/turn 容器)
- `name`: `llm:<loop>` / `tool:<name>` / `turn:<loop>` / `chat`
- `metadata.loop_name`: `root` / `agent:<hex8>` / `<none>`
- `metadata.gen_index`: generation 在 loop 内的序号
- `metadata.turn_index`: turn 在 loop 内的序号
- `level`: `DEFAULT` / `ERROR`
- `statusMessage`: 错误详情

### 3.3 Generation 的 Input/Output 结构

**Input**（进入模型的完整上下文）：
```json
{
  "messages": [
    {"role": "system", "content": "..."},
    {"role": "user", "content": "..."},
    {"role": "assistant", "content": "...", "tool_calls": [...]},
    {"role": "tool", "content": "...", "tool_call_id": "..."}
  ],
  "tools": [
    {"type": "function", "function": {"name": "...", "description": "...", "parameters": {...}}}
  ]
}
```

**Output**（模型响应）：
```json
{
  "content": "...",
  "tool_calls": [
    {"id": "...", "type": "function", "function": {"name": "...", "arguments": "..."}}
  ],
  "_usage": {"input_tokens": 1234, "output_tokens": 567}
}
```

---

## 四、用户任务提取与分析

### 4.1 定位用户原始请求

用户任务出现在两个位置：
1. **trace input**: `input.session_id` 关联的 Blade session 的第一条 user message
2. **root loop 的第一次 generation input**: `messages` 列表中第一个 `role=user` 的 content

```bash
# 查看 root loop 第一次 generation 的 user message
uv run python .claude/skills/langfuse-debug/scripts/langfuse_trace.py context <trace_id> | jq '.loop_summaries[] | select(.loop=="root") | .first.first_user_preview'
```

### 4.2 任务拆解追踪

当根智能体调用 `fork:Agent` 时，子智能体的任务边界在：
- **tool span input**: `tool:fork:Agent` 的 `input.prompt`（tracing 直接把工具参数写入 observation `input`，没有 `arguments` 包装层）
- **child loop 第一次 generation**: `messages` 中第一个 user message，包含父智能体注入的摘要

**分析要点**：
- 子智能体任务是否明确？prompt 是否包含足够上下文？
- 父智能体是否提供了 `<parent-agent-history-digest>`？
- 子智能体是否收到 `_CHILD_AGENT_ASKUSER_INSTRUCTION`？

---

## 五、提示词（Prompt）模式分析

### 5.1 System Section 与 User Context

模型输入由 `PromptAssembler` 统一组装：
1. **System Sections**：平台基座、身份、Mode、工具指导、稳定 Skill 工作原则、压缩归档、headless 等稳定规则。
2. **Sourced User Context**：`agent-instructions`（项目说明）、`skill-catalog`（可用能力）、`runtime-context`（当前工作环境）；根 loop 以独立 `kind: context` 条目持久化。
3. **请求级 reminder**：Memory 和 Hub 自动搜索结果跟随当前用户消息，不写入 system prompt，也不属于 durable Context。

AGENTS.md / CLAUDE.md / Solution `AGENTS.md.j2` 正文、动态 Skill catalog、cwd、日期和运行环境都不应出现在 system message 中。

**在 Langfuse 中查看**：
- root loop 第一次 generation 的 `messages[0].content`（role=system）
- 在后续 user messages 中按 `_context` / entry id 对应三类 Context，检查 name、order、action、revision
- 对比不同 loop 的 system sections；子 loop 的 Context 一次性放入初始 user prompt，不建立独立投影

### 5.2 子智能体 Prompt 构造

```python
# _engine_fork_helper.py 中子智能体 prompt 构建
user_prompt_parts = [
    parent_history_summary,           # 父 loop 工具调用历史摘要（若有）
    *ordered_context_snapshots,       # 项目说明 / 可用能力 / 当前工作环境
    f"# 你的任务\n\n{request.prompt}",
]
user_prompt = inject_user_message(join(user_prompt_parts), request_level_injections)
```

**分析要点**：
- 子智能体的 user prompt 是否按 parent history summary → Contexts → task 排列？
- 三类 Context 是否位于 `# 你的任务` 之前？
- Memory / Hub 自动搜索等 request-level injections 是否也进入最终 user prompt？
- 子智能体 system sections 是否与它自己的 Mode / 工具集合一致？

### 5.3 历史压缩（Compaction）对 Prompt 的影响

当上下文超过阈值时，compactor 会：
1. **Inline archive**: 大型工具结果（>10KB）归档到文件，替换为摘要
2. **Summary compaction**: 用 LLM 生成历史摘要，替换原始 messages
3. **Truncation fallback**: 直接截断旧消息

**在 Langfuse 中识别**：
- `has_compaction_summary`: generation input 中是否含 `<compaction-summary>`
- `has_parent_digest`: 是否含 `<parent-agent-history-digest>`
- 查看 messages 列表长度变化：`first.messages` vs `last.messages`

---

## 六、模型调用（Model Invocation）细节分析

### 6.1 Generation 指标

```json
{
  "model": "claude-sonnet-4-20250514",
  "latency": 12.34,
  "usage_details": {
    "input_tokens": 15000,
    "output_tokens": 2000
  },
  "metadata": {
    "loop_name": "root",
    "gen_index": 3,
    "duration_ms": 12340
  }
}
```

**分析维度**：
- **Latency 异常**: 某次 generation 明显慢于同 loop 其他次
- **Token 增长**: input_tokens 逐次增长说明上下文膨胀
- **Model 切换**: 是否出现非预期的模型变更
- **Error 模式**: `level=ERROR` 的 generation 及其原因

### 6.2 工具调用链分析

```
llm:root (gen 1)
  → tool:Read (input: {path: "..."}, output: "...")
  → tool:Agent (input: {description: "...", prompt: "..."})
    → [子智能体运行，产生新 observations]
  → llm:root (gen 2, 包含 tool 结果)
```

**分析要点**：
- 工具调用顺序是否符合预期？
- 工具参数是否正确？（对比 schema）
- 工具结果是否过大导致后续 generation input 膨胀？
- `fork:Agent` 是否被正确调用？子智能体是否正常返回？

### 6.3 子智能体上下文隔离分析

**关键检查项**：

1. **子智能体首次上下文**：
   - 应包含：父摘要 + 子智能体约束 + 明确任务
   - 不应包含：根智能体完整 tool/assistant 历史

2. **父摘要质量**：
   - 有 `<parent-agent-history-digest>` 但摘要太弱（如"某技能已加载"）
   - 需要检查父 prompt 是否补足文件路径、前置产物、决策结果

3. **子智能体内部膨胀**：
   - 反复读取大文件
   - 写入大文档
   - 重复工具失败
   - 工具输出未摘要化进入历史

---

## 七、可执行的洞察与报告

### 7.1 自动化检查清单

使用 `context` 命令输出后，按以下清单分析：

| 检查项 | 正常标准 | 异常信号 |
|--------|----------|----------|
| root loop 首次 context | messages < 10, chars < 20K | 过大说明初始 prompt 冗余 |
| root loop 末次 context | chars < 100K | 超过说明未拆分或 compaction 失效 |
| 子智能体数量 | >= 1（复杂任务） | 0 说明任务未拆分 |
| 子智能体首次 context | has_parent_digest=true | false 说明摘要丢失 |
| 子智能体末次 context | chars < 100K | 超过说明子任务过大 |
| compaction 标记 | has_compaction_summary 适时出现 | 从未出现说明阈值设置过高 |
| 错误观测 | 0 个 ERROR level | 有 ERROR 需分析原因 |
| 工具失败模式 | 无重复同类错误 | 重复 schema 错误需修复工具 |

### 7.2 常见异常模式与诊断

#### 模式 1：根智能体上下文膨胀，无子智能体
```
loops: {"root": 15}
max_generation_chars: 180000
suspicious: [{"kind": "root_context_overgrown_without_child_loops"}]
```
**诊断**：任务未拆分为子智能体，所有工作都在 root 完成。
**建议**：检查 fork:Agent 调用逻辑，或任务拆分策略。

#### 模式 2：子智能体缺少父摘要
```
loop: "agent:abc12345"
first.has_parent_digest: false
first.chars: 50000
```
**诊断**：子智能体继承了过多原始历史，缺少有效的父摘要。
**建议**：检查 compaction/summarizer 是否正常工作。

#### 模式 3：子智能体上下文膨胀
```
loop: "agent:abc12345"
first.chars: 15000
last.chars: 120000
growth.chars_ratio: 8.0
```
**诊断**：子智能体内部工作过多，或工具输出未归档。
**建议**：检查是否反复读取大文件，或工具结果应摘要化。

#### 模式 4：LangChain Schema 错误
```
tool: "tool:SomeTool"
level: "ERROR"
statusMessage: "Input should be a valid string"
```
**诊断**：模型生成的 tool arguments 与 schema 不匹配。
**建议**：检查工具 schema 是否对 LLM 友好，或模型是否理解参数类型。

#### 模式 5：Trace 归因错误
```
trace.sessionId: null
trace.input.session_id: "actual-id"
```
**诊断**：Langfuse 顶层 sessionId 未设置，但 input 中有正确值。
**建议**：使用 `input.session_id` 而非顶层 `sessionId` 过滤。

### 7.3 生成可复现的排查命令

分析完成后，输出可直接使用的命令：

```bash
# 查看该 session 的所有 trace
uv run python .claude/skills/langfuse-debug/scripts/langfuse_trace.py session <session_id> --limit 100

# 查看特定 trace 详情
uv run python .claude/skills/langfuse-debug/scripts/langfuse_trace.py trace <trace_id>

# 查看上下文分析
uv run python .claude/skills/langfuse-debug/scripts/langfuse_trace.py context <trace_id>

# 直接在浏览器打开
open "<langfuse_url>/project/<project_id>/traces/<trace_id>"
```

---

## 八、UI URL 构造

```text
<langfuse_url>/project/<projectId>/traces/<traceId>
```

- `projectId`: 从脚本输出的 `trace.project_id` 获取
- `traceId`: 从 `trace.trace_id` 获取
- 用户贴 URL 时，提取 host 和 traceId 即可回到 CLI 分析

---

## 九、汇报格式

回复用户时保持完整证据链：

```
对象：trace_id=<id> / session_id=<id> / chat_run_id=<id> / model=<model> / status=<status>

结论：<一句话问题类型>

证据：
- loop 分组：<root: N gen, agent:X: M gen>
- 关键 observation：<id> <name> <level>
- first context：<chars> chars, <messages> messages, <roles>
- last context：<chars> chars, <messages> messages
- 异常信号：<suspicious 条目>

解释：
<这些证据如何说明上下文/工具/LangChain 哪里异常>

下一步：
<如需改代码，指向具体文件；如只是运行问题，给出可复用命令>
```

**除非用户明确要求，不要贴完整 prompt 或大段 input/output。**

---

## 十、踩坑经验汇总

1. **不要信任 trace 顶层 sessionId**，用 `input.session_id`
2. **不要按 trace name 判断角色**，用 `metadata.loop_name`
3. **v2 API 在 OSS 上不可用**，用 `legacy-observations-v1s`
4. **单页 limit=100**，大数据量必须分页
5. **traces list 不给完整 observations**，需要二次查询
6. **子智能体 loop_name 格式**: `agent:<8位hex>`，不是 `child` 或 `sub`
7. **fork:Agent 的 tool span 在 root loop**，子智能体的 generation 在 `agent:*` loop
8. **compaction 摘要文本**: 查找 `<compaction-summary>` 或 `历史压缩归档`
9. **父摘要文本**: 查找 `<parent-agent-history-digest>`
10. **子智能体约束**: 查找 `你是一个子智能体` 或 `_CHILD_AGENT_ASKUSER_INSTRUCTION`
