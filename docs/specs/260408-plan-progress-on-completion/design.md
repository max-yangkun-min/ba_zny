# 技术设计

## 概览

三个变更点：
1. agent loop 内文本输出时触发 plan 进度审查
2. 增强 `_final_pass` prompt
3. max_turns 超限时生成工具调用摘要 + 环境变量配置

所有变更集中在 `core/runtime/loop.py`、`host/orchestrator/plan_progress.py`、`host/orchestrator/chat.py`、`host/_engine_helpers.py`、`host/llm/config.py` 五个文件。

## 变更 1：Loop 内文本输出触发 plan 进度审查

**文件**: `core/src/blade_agent/core/runtime/loop.py`

在 `not tool_calls` 分支（line 438-455）的三个出口点前，加入 plan 进度审查触发：

```python
def _should_trigger_plan_review(text: str) -> bool:
    """长文本（>200字符）且不以问号结尾 → 可能是任务完成总结。"""
    stripped = text.strip()
    return len(stripped) > 200 and not stripped.endswith("?") and not stripped.endswith("？")

# 在 not tool_calls 分支内，三个位置统一触发：
if plan_progress_tracker is not None and _should_trigger_plan_review(last_output):
    plan_progress_tracker.schedule_update(
        conversation=list(conversation),
        loop_name=context.loop_name,
        trigger_tool="text_output",
    )
```

触发点：
- Stop hook deny → `continue` 之前
- Background follow-up → `continue` 之前  
- Loop 正常返回 → `return` 之前

**节流**（回应 review #6）：`schedule_update` 是非阻塞入队，`_worker` 的同 loop 合并会自动去重突发 burst。对于"长总结 → Stop deny → 再总结"循环场景，依赖 LLM tracker 自身"无变化返回空数组"的判断即可，不额外加节流——因为连续 Stop deny 本身就罕见，且每轮确实可能有新的 step 进展。

## 变更 2：增强 `_final_pass` prompt

**文件**: `host/src/blade_agent/host/orchestrator/plan_progress.py`

当前 `_final_pass` 的 prompt 过于简短，且没有提供最终输出的锚点（review #7）。改为：

```python
# 提取对话中最后一条 assistant 消息作为显式锚点
last_assistant_text = ""
for msg in reversed(conversation):
    if msg.get("role") == "assistant" and msg.get("content"):
        last_assistant_text = str(msg["content"])[:2000]
        break

final_conversation = [
    *list(conversation),
    {
        "role": "user",
        "content": (
            "智能体已完成本轮对话。请逐一审查 PLAN.yaml 中每个 step 的状态：\n"
            "1. 对照 done_when 条件和对话内容，判断是否有 step 应从 running 变为 done\n"
            "2. 对照对话中的失败信息，判断是否有 step 应标记为 failed\n"
            "3. 特别关注最后几轮对话中完成的工作\n"
            "无变化则返回空数组。\n\n"
            f"智能体最终输出：\n{last_assistant_text}"
        ),
    },
]
```

## 变更 3：max_turns 超限生成摘要

### 3a. 语义澄清（回应 review #1）

`max_turns` 限制的是 **LLM 轮次**，不是工具调用次数。同一轮可以有多个 tool calls。摘要中准确描述为"执行轮次"，工具调用日志使用独立递增的 `call_index`。

### 3b. 环境变量配置

**文件**: `host/src/blade_agent/host/llm/config.py`

```python
max_turns: int = Field(
    default=100,
    validation_alias=AliasChoices("AGENT_MAX_TURNS", "MAX_TURNS", "max_turns"),
)
```

### 3c. max_turns 传递链路（回应 review #2, #3）

**方案**：`ChatOrchestrator` 新增 `_default_max_turns`，用作全局默认值。当前项目不需要 mode 级差异化（CLAUDE.md: "不需要考虑向后兼容"），直接覆盖 `mode.max_turns`。

**文件**: `host/src/blade_agent/host/orchestrator/chat.py`

```python
class ChatOrchestrator:
    def __init__(self, ..., default_max_turns: int = 100):
        self._default_max_turns = default_max_turns
    
    async def _run_chat(self, ...):
        max_turns=self._default_max_turns,
```

**文件**: `host/src/blade_agent/host/engine.py`

```python
self._chat_orchestrator = ChatOrchestrator(..., default_max_turns=config.max_turns)
```

**fork agent 传递**：在 `ForkRequest` 上新增 `max_turns: int` 字段，由 `ForkToolProvider` 从 `ToolCallContext` 传入，`spawn_fork_agent` 透传给 `agent_loop()`。同时通过 `ToolResult.metadata` 传递 `finish_reason`。

**文件**: `host/src/blade_agent/host/tool_host/fork.py`（ForkRequest）

```python
@dataclass
class ForkRequest:
    ...
    max_turns: int = 100
```

**文件**: `host/src/blade_agent/host/_engine_helpers.py`

```python
async def spawn_fork_agent(*, ...) -> ToolResult:
    result = await agent_loop(..., max_turns=request.max_turns)
    metadata = {}
    if result.finish_reason == "max_turns":
        metadata["finish_reason"] = "max_turns"
    return ToolResult(output=result.output, metadata=metadata or None)
```

### 3d. 工具调用记录与摘要生成

**文件**: `core/src/blade_agent/core/runtime/loop.py`

**记录点**（回应 review #5）：在拿到每个 `tool_call` 后、执行前立即记录，确保 deny/fail 分支也被捕获：

```python
tool_call_log: list[tuple[int, str, str]] = []  # (call_index, tool_name, args_summary)
call_index = 0

for tool_call in tool_calls:
    ...
    call_index += 1
    tool_call_log.append((call_index, resolved_tool_name or llm_tool_name, _summarize_args(parsed_arguments)))
    # 然后执行工具
```

**`_summarize_args`**（回应 review #4）：对每个 value 单独截断后再拼接，避免序列化大文件内容。总长度 cap 120 字符：

```python
def _summarize_args(args: dict[str, Any]) -> str:
    if not args:
        return ""
    parts = []
    for key, value in args.items():
        v = str(value)
        if len(v) > 40:
            v = v[:37] + "..."
        # 转义 markdown 特殊字符
        v = v.replace("\n", " ").replace("|", "\\|").replace("`", "")
        parts.append(f"{key}={v}")
    result = ", ".join(parts)
    return result[:120] + "..." if len(result) > 120 else result
```

**摘要生成**：使用列表格式（而非表格），避免参数内容破坏 markdown：

```python
def _build_max_turns_summary(
    tool_call_log: list[tuple[int, str, str]], max_turns: int, last_output: str
) -> str:
    lines = [
        f"⚠️ 因超过 {max_turns} 轮执行，智能体被中断。",
        f"共执行 {len(tool_call_log)} 次工具调用。\n",
    ]
    if last_output.strip():
        preview = last_output.strip()[:500]
        lines.append(f"**最后输出**：{preview}\n")
    lines.append("**工具调用记录**：\n")
    for idx, name, args in tool_call_log:
        args_part = f" — {args}" if args else ""
        lines.append(f"{idx}. `{name}`{args_part}")
    return "\n".join(lines)
```

### 3e. trigger_tool 合并（回应 review #8）

`_worker` 的同 loop 合并会使 `text_output` 覆盖先前的 `workspace_changed` 触发。这不影响 plan 状态准确性，仅影响审计日志。当前可接受，后续如有需要可改为保留多个触发来源。

## 需要修改/新建的文件

| 文件 | 变更类型 |
|------|---------|
| `core/src/blade_agent/core/runtime/loop.py` | 修改：plan 审查触发 + 工具调用日志 + 超限摘要 |
| `host/src/blade_agent/host/orchestrator/plan_progress.py` | 修改：增强 `_final_pass` prompt |
| `host/src/blade_agent/host/orchestrator/chat.py` | 修改：接收 `default_max_turns` |
| `host/src/blade_agent/host/engine.py` | 修改：传递 `config.max_turns` |
| `host/src/blade_agent/host/_engine_helpers.py` | 修改：fork agent 接收/透传 `max_turns` + `finish_reason` |
| `host/src/blade_agent/host/llm/config.py` | 修改：新增 `AGENT_MAX_TURNS` alias |
| `host/src/blade_agent/host/tool_host/fork.py` | 修改：ForkRequest 新增 `max_turns` |

## 测试策略

- 单元测试：`test_core_loop.py` 新增用例测试 max_turns 摘要生成和 plan 审查触发
- 现有测试需验证不被破坏（特别是 `test_orchestrator_chat.py` 中 max_turns 断言）
