---
name: langfuse-debug
description: >
  调试 blade-agent 在本地 Langfuse 中记录的 LLM、LangChain 工具、根智能体与子智能体运行过程。
  当用户提到 Langfuse、本地自部署实例、trace/session 链路、模型上下文、工具调用、子智能体、
  LangChain 对接、长流程异常、提示词/历史构造或希望解释智能体为什么这样工作时使用本技能。
---

# Langfuse 调试

用本技能还原 `blade-agent` 一次运行里发生了什么：请求从项目 tracing 层进入 Langfuse 后，根智能体、子智能体、LLM generation、LangChain tool/span 如何组织，哪些上下文进入了模型，哪里开始偏离预期。

## 项目结构速记

- Langfuse provider：`host/src/blade_agent/host/tracing/langfuse.py`
- tracing 装饰 LLM client：`core/src/blade_agent/core/tracing.py`
- trace header 生成/透传：`host/src/blade_agent/host/orchestrator/chat.py`、`host/src/blade_agent/host/_engine_helpers.py`
- LangChain 工具执行错误通常来自：`host/src/blade_agent/host/execution/langchain_runner.py`
- trace 里最可靠的归因字段通常不是 Langfuse 顶层 `sessionId`，而是 trace input 里的 `session_id` / `chat_run_id`，以及 observation metadata 里的 `loop_name`。

## 一次命中命令

Langfuse 地址优先从 `.env` 或环境变量读取：

- `LANGFUSE_HOST`
- `LANGFUSE_BASE_URL`

如果当前环境没有配置，先让用户提供地址，或从用户贴出的 Langfuse URL 中提取 host。也可以在命令里显式传 `--host <langfuse_url>`。

CLI 示例：

```bash
langfuse --env .env --host <langfuse_url> ...
```

先确认 CLI 可用：

```bash
langfuse --env .env --host <langfuse_url> api __schema
```

列最近复杂 trace：

```bash
uv run python .claude/skills/langfuse-debug/scripts/langfuse_trace.py list --limit 100 --top 20
```

按 Blade session 找 trace：

```bash
uv run python .claude/skills/langfuse-debug/scripts/langfuse_trace.py session <blade_session_id> --limit 100
```

看 trace 树、错误、工具和 generation 摘要：

```bash
uv run python .claude/skills/langfuse-debug/scripts/langfuse_trace.py trace <trace_id>
```

看上下文如何构建和膨胀：

```bash
uv run python .claude/skills/langfuse-debug/scripts/langfuse_trace.py context <trace_id>
```

## Langfuse API 踩坑

- 本地 OSS Langfuse 的 v2 `observations list/get` 和 `traces get` 可能返回 `404`，提示只支持 Cloud beta；直接用 `legacy-observations-v1s list/get`。
- 单页 `limit` 最大通常是 100；需要分页。
- `traces list --fields core,observations,io,metrics` 只给 observation id 列表，不给完整 input/output；要再查 observations。
- 不要按 trace 顶层 `sessionId` 过滤排查，本项目经常是 `null`；用 trace input 的 `session_id`。
- 不要按 trace name 判断角色。`chat`、`turn:agent:*` 都可能包含 root 和多个 agent loop；以 observation 的 `metadata.loop_name` 分组。

## UI URL 规则

如果用户想在页面看，构造这个 URL：

```text
<langfuse_url>/project/<projectId>/traces/<traceId>
```

`projectId` 可从脚本输出的 `trace.project_id` 取。用户贴 Langfuse URL 时，提取 host 和 `<traceId>` 即可回到 CLI 分析。

## 排查路线

1. **定位对象**：先拿到 trace id 或 Blade session id。没有 id 时，用 `list` 找最近高 observation/长 latency/failed/paused 的 trace。
2. **还原时间线**：用 `trace` 看 `llm:* -> tool:* -> llm:*` 树，按 `startTime` 找第一次异常。
3. **按 loop 分组**：看 `counts.loops`。`root` 是根智能体；`agent:<id>` 是子智能体或子流程；`<none>` 通常是顶层 `chat` span。
4. **看模型上下文**：用 `context` 看每个 loop 的 first/last generation。重点是 message 数、字符数、是否有 `<parent-agent-history-digest>`、是否有 compaction 标记。
5. **看 LangChain 工具错误**：`tool:*` 的 `level=ERROR` 和 `statusMessage` 常直接给出 pydantic/schema 错误。反复同类错误时，判断是模型没理解 schema，还是工具 schema 设计不适合 LLM。
6. **给出结论**：明确问题类型，不要只说“模型不行”。常见类型包括 trace 归因错、root 未拆分、子任务摘要太弱、上下文膨胀、工具 schema 不友好、工具结果太大进入历史、compaction/历史构造不符合预期。

## 上下文/历史构造怎么看

`context` 输出里的几个字段最重要：

- `loop_summaries[*].first`：该 loop 第一次给模型的上下文，判断起点是否干净。
- `loop_summaries[*].last`：该 loop 最后一次给模型的上下文，判断是否膨胀。
- `has_parent_digest`：是否有父智能体摘要；有摘要不代表摘要质量够好，还要看 `first_user_preview`。
- `has_child_instruction`：是否有子智能体沟通约束。
- `has_compaction_summary`：是否经过历史压缩。
- `fork_spans[*].input.prompt`：父智能体给子智能体的真实任务边界。

经验判断：

- 子智能体首次上下文一般应是少量 messages，包含父摘要、子智能体约束和明确任务；不应继承根智能体完整 tool/assistant 历史。
- 根智能体如果一路只有 `root`，且 generation 很多、last context 很大，通常是任务没有拆出去，不是子智能体隔离问题。
- 有 `<parent-agent-history-digest>` 但摘要只写“某技能已加载”时，子智能体仍可能缺上下文；需要看父 prompt 是否补足文件路径、前置产物和决策结果。
- 子智能体内部也可能膨胀；这时看是否反复读取大文件、写入大文档、重复工具失败，或工具输出是否应该摘要化后进入历史。

## 常见错误模式

- **LangChain schema 错误**：`Input should be a valid string`、`Field required`、`model_type` 等，通常在 `tool:*` 的 `statusMessage`。检查 `llm:* output.tool_calls` 的 arguments 和工具 schema 是否匹配。
- **RunSkillTool 顺序错误**：错误信息类似“必须先调用 ListSkillTools”。这是技能工具门禁，不是 Langfuse 问题。
- **trace 混在一起**：同一 trace 里可能有 root 和多个 agent loop；Langfuse UI 看起来像混在一起，CLI 必须按 `metadata.loop_name` 分组。
- **上下文过长**：看 `max_generation_chars`、`last.messages`、`last.roles`。不要只看 observation 数。
- **结果文件找不到/路径错**：`file_ops:Read` 错误里通常有 cwd 和目录列表，优先检查 workspace 路径和文件名，而不是猜模型漏读。

## 汇报要求

回复用户时保持证据链：

- 对象：trace id / Blade session id / chat_run_id / model / status。
- 结论：一句话说明问题类型。
- 证据：loop 分组、关键 observation id、first/last context 数据、短摘录。
- 解释：这些证据如何说明上下文、工具或 LangChain 对接哪里异常。
- 下一步：如需改代码，指向具体文件；如只是运行问题，给出可复用的过滤/URL/命令。

除非用户明确要求，不要贴完整 prompt 或大段 input/output。
