# 技术设计 — 子智能体 AskUserQuestion 暂停与恢复

## 1. 架构概览

当前 root 层的 AskUserQuestion pause/resume 模型是**无状态的**：所有中间状态都通过共享的 history store 持久化，resume 时由 `ContextBuilder.build_llm_context()` 把 `ask_user_answer` 历史条目合成回 LLM 的 tool_result 消息，`agent_loop` 从头跑一次即可。

设计目标：**让 child 尽量复用 root 的无状态模型**，最大化一致性、最小化新机制。

### 核心改动分三层

```
core/runtime:
  ToolResult 新增 pause 字段 → 工具可主动请求 loop 暂停
  agent_loop 识别 tool_result.pause → 返回 paused 结果

host:
  fork 工具：child 暂停时返回 pause 型 ToolResult（冒泡到父）
  spawn_fork_agent：让 child 的 entries 写入共享 history（带 child loop_name）
  engine._chat：按 tool_call_id 路由答案到对应 loop
  新增 "fork-resume" 路径：child 从历史重建、跑到 completed 后把结果作为 fork 的 ToolResult 注入父历史

projections:
  pause 投影带 source_loop 的 description（从 agent:start 事件取）

web:
  AskUserQuestionBlock 读取 source_loop 信息，条件渲染"子智能体「XXX」在等待回答"
```

## 2. 关键机制

### 2.1 pause 作为工具返回值（D-02 的运行时基础）

**改动**：`core/runtime/types.py` 的 `ToolResult` 新增 `pause: dict | None = None`。

```python
@dataclass(slots=True)
class ToolResult:
    output: str
    is_error: bool = False
    metadata: dict[str, Any] | None = None
    pause: dict[str, Any] | None = None   # 新增
```

`core/runtime/loop.py` 在 `tool:result:done` 之后增加判断：

```python
if tool_result.pause is not None and not tool_result.is_error:
    return AgentLoopResult(
        output=last_output,
        turns_used=turns_used,
        pause_tool=tool_result.pause,
        finish_reason="paused",
    )
```

语义：工具可以显式请求 loop 暂停，`pause` 字典的结构与现有 `pause_on_tools` 产生的 `pause_tool` 一致（`name` / `arguments` / `tool_call_id` / 可选 `source_loop`）。

**为什么这样设计**：无需引入新异常或回调；与 `pause_on_tools` 机制对称；fork 工具只是把 child 的 pause_tool 透传出来。

### 2.2 child 状态保存策略

**选择：持久化到共享 history + 内存 pause registry**（不做完整进程级持久化）

- child 的 agent_loop 复用 `on_entry=_record_interaction_message` 把 entries 写入 `HistoryStore`，entries 带 `loop_name = <child_loop_name>`（已有字段）
- Engine 新增 `_fork_pause_registry: dict[str, ChildPauseState]`，key 是 `tool_call_id`（即 child 触发 AskUserQuestion 的 tool_call_id），value 包含 resume 所需的"不可从历史复原"的配置：

```python
@dataclass(frozen=True, slots=True)
class ChildPauseState:
    session_id: str
    child_loop_name: str
    parent_loop_name: str                # 通常是 "root"
    parent_tool_call_id: str              # 父发起 fork 时的 tool_call_id
    description: str                      # child description，UI 展示用
    skill_id: str | None
    system_prompt: str
    tool_registry_token: str | None       # 用于重建 child 工具集
    llm_config: LLMRequestConfig
    cwd: str
    max_turns_remaining: int
    parent_trace_context: dict[str, str] | None
    initial_user_prompt: str              # child 启动时的 request.prompt
    parent_llm_history_snapshot: list[dict]   # fork 时 parent 的 llm_history 快照
```

**已知局限**：进程重启会丢失 pause registry，用户此时 resume 将收到"pause 已失效，请重新发起"的错误。本迭代不做持久化；后续可考虑序列化到 SessionIndex。requirements.md 需求 2.2 以此为准。

**并发约束**：同一 session 同时只允许一个活跃的 child pause。新 `chat:send`（非 resume）若检测到 registry 中有未消费的 pause，返回错误提示先回答挂起的问题。

### 2.3 fork 工具的 pause 冒泡

`spawn_fork_agent` 改造要点：

1. 给 `agent_loop` 传 `on_entry` = 共享 history 的 record 函数（child entries 进入共享 history，带 child `loop_name`）
2. 传 `pause_on_tools = {"builtin:AskUserQuestion"}`（之前 child loop 没传，所以 child 不会暂停 — 这是 bug 根因之一）
3. child 返回 `finish_reason="paused"` 时：
   - 构造 `ChildPauseState` 存入 `_fork_pause_registry[child_pause_tool_call_id]`
   - 返回 `ToolResult(output=<child 当前 last_output>, pause={**child_pause_tool, "source_loop": {"name": child_loop_name, "description": description}})`
4. child 正常完成时：维持现有行为（返回 output 的 ToolResult）

fork 工具的 `call_tool` 本身的 `tool_call_id` 是"父调用 fork 的那次"；child 内部的 AskUserQuestion 的 `tool_call_id` 才是我们用来 resume 的 key，两者要区分。ChildPauseState 里同时保存 `parent_tool_call_id`（fork 那次）和 `child_pause_tool_call_id`（registry 的 key）。

### 2.4 答案路由与 resume（D-03）

`engine._chat` 现状：`if askuser_answer is not None` 硬编码 `loop_name="root"`。

改为：

```python
if askuser_answer is not None:
    tool_call_id = askuser_answer.get("tool_call_id")
    pause_state = self._fork_pause_registry.get(tool_call_id) if tool_call_id else None

    if pause_state is not None:
        # child-resume 路径
        return await self._resume_child_fork(
            session_id=session_id,
            askuser_answer=askuser_answer,
            pause_state=pause_state,
            event_handler=event_handler,
            ...
        )
    else:
        # root-resume 路径（现有逻辑），但 loop_name 取真实值
        loop_name = self._lookup_loop_name_for_tool_call(session_id, tool_call_id) or "root"
        history.append({"kind": "ask_user_answer", "loop_name": loop_name, "data": ...})
```

### 2.5 `_resume_child_fork` 流程

伪代码：

```python
async def _resume_child_fork(self, *, session_id, askuser_answer, pause_state, event_handler):
    # 1. 写 child 的 ask_user_answer 条目到共享 history（loop_name = child_loop_name）
    history_store.append({
        "kind": "ask_user_answer",
        "loop_name": pause_state.child_loop_name,
        "data": askuser_answer,
    })

    # 2. 从 history 重建 child 的 llm_history：过滤 loop_name == child_loop_name 的条目，
    #    用 ContextBuilder 同样的策略把 ask_user_answer 合成为 tool_result 消息。
    child_history = context_builder.build_child_llm_context(
        session_id,
        child_loop_name=pause_state.child_loop_name,
        parent_history_snapshot=pause_state.parent_llm_history_snapshot,
        initial_user_prompt=pause_state.initial_user_prompt,
    )

    # 3. 重建 child 的 tool_registry（从 pause_state.tool_registry_token；token 是 Engine 侧
    #    已有的 registry 快照机制，详见 orchestrator._scoped_registry_token）
    child_tool_registry = self._tool_registry_from_token(pause_state.tool_registry_token)

    # 4. 再跑一次 child agent_loop；传同样的 pause_on_tools 以支持多轮问答
    child_result = await agent_loop(
        system_prompt=pause_state.system_prompt,
        history=child_history,
        tool_specs=child_tool_registry.to_llm_schema(),
        call_tool=child_tool_registry.call_tool,
        resolve_tool_name=child_tool_registry.resolve_from_llm,
        context=ToolCallContext(
            session_id=session_id,
            loop_name=pause_state.child_loop_name,
            cwd=pause_state.cwd,
            max_turns=pause_state.max_turns_remaining,
            trace_context=pause_state.parent_trace_context,
            event_handler=event_handler,
            mode=...,
            tool_registry=child_tool_registry,
        ),
        pause_on_tools={"builtin:AskUserQuestion"},
        max_turns=pause_state.max_turns_remaining,
        event_handler=event_handler,
        on_entry=_record_interaction_message,  # 继续持久化 child entries
    )

    if child_result.finish_reason == "paused":
        # 多轮问答：更新 pause registry（新 tool_call_id），转成 pause 冒泡事件给 orchestrator
        new_pause_tool_call_id = child_result.pause_tool["tool_call_id"]
        self._fork_pause_registry.pop(pause_state.child_pause_tool_call_id, None)
        self._fork_pause_registry[new_pause_tool_call_id] = replace(
            pause_state,
            child_pause_tool_call_id=new_pause_tool_call_id,
            max_turns_remaining=pause_state.max_turns_remaining - child_result.turns_used,
        )
        # 发射 pause 投影事件；不 resume 父
        return _pause_bubble_chat_result(child_result, pause_state)

    # 5. child completed：清理 registry，把 child output 作为 fork 的 tool_result 注入父 history
    self._fork_pause_registry.pop(pause_state.child_pause_tool_call_id, None)
    history_store.append({
        "kind": "tool_result",       # 复用现有父视角的 fork tool_result 条目 kind
        "loop_name": pause_state.parent_loop_name,
        "data": {
            "tool_call_id": pause_state.parent_tool_call_id,
            "function": {"name": "fork:Agent"},
            "content": child_result.output,
            "is_error": False,
        },
    })

    # 6. 继续父 orchestrator.chat —— 父会从历史重建并从暂停点继续
    return await self._chat_orchestrator.chat(ChatRequest(...), event_handler=event_handler)
```

### 2.6 `ContextBuilder.build_child_llm_context`

新增方法。逻辑：

1. 从历史中过滤 `loop_name == child_loop_name` 的条目
2. 前置拼接 `parent_llm_history_snapshot`（fork 时的快照）+ `{"role": "user", "content": initial_user_prompt}`
3. 复用现有 `build_llm_context` 的条目→LLM 消息转换（含 `ask_user_answer` → tool_result 的合成规则）

注意：parent_llm_history_snapshot 存在 `ChildPauseState` 里，不从共享历史重新推导，保证与 child 初次启动时看到的上下文完全一致。

### 2.7 Tool Registry Token

orchestrator 已有 `_scoped_registry_token` 概念。fork 场景下 child 的 `ToolRegistry` 是 `source_registry.subset(...)`，为了 resume 能重建，我们把生成该 subset 的参数（include_providers、exclude_tools）存在 `ChildPauseState`，resume 时调 `source_registry.subset(...)` 重新产生，而不是序列化整个 registry 对象。

### 2.8 UI / 投影层改动（D-04）

- `agent:start` 事件已含 `description`。`ProjectionBuilder` 把 `loop_name → description` 建立映射（以 session 为作用域）
- AskUserQuestion 的投影新增字段 `source_loop: {loop_name, description} | null`。loop_name == "root" 时为 null（保持向后兼容）
- 前端 `AskUserQuestionBlock` 读取 `source_loop`：非空时顶部加一行"子智能体「{description}」在等待你的回答"
- 流式通道：pause 冒泡事件在父 loop 发射时带上 source_loop
- 历史通道：ProjectionBuilder 根据 tool_call 所在 entry 的 loop_name 解析 source_loop，确保两通道一致

## 3. 文件清单（预估）

| 文件 | 改动 |
|---|---|
| `core/src/blade_agent/core/runtime/types.py` | `ToolResult` 加 `pause` 字段 |
| `core/src/blade_agent/core/runtime/loop.py` | 识别 `tool_result.pause` 并返回 paused |
| `host/src/blade_agent/host/_engine_helpers.py` | `spawn_fork_agent`：传 `on_entry` + `pause_on_tools`；paused 时冒泡 |
| `host/src/blade_agent/host/engine.py` | 新增 `_fork_pause_registry`、`_resume_child_fork`；改 `_chat` 路由逻辑 |
| `host/src/blade_agent/host/sessions/context_builder.py`（或等价位置） | 新增 `build_child_llm_context` |
| `host/src/blade_agent/host/tool_host/fork.py` | ChildPauseState 需要的 subset 参数记录 |
| `host/src/blade_agent/host/projections/builder.py` | loop_name→description 映射；AskUser 投影带 source_loop |
| `web/packages/core/src/types/`（或投影 schema） | AskUser 数据结构加 source_loop |
| `web/packages/core/src/components/chat/AskUserQuestionBlock.tsx` | 条件渲染来源 loop 标注 |
| `tests/test_orchestrator_engine.py` 或新增 `tests/test_fork_pause_resume.py` | 端到端：child 问答→resume→child 再问答→最终 completed→父继续 |

预估 ~9 文件。

## 4. 测试策略

- **单测**：
  - `ToolResult.pause` 传播：loop.py 识别、agent_loop 返回 paused
  - fork 工具在 child paused 时产出 pause 冒泡的 ToolResult
  - `_fork_pause_registry` 的注册/清理（单轮、多轮、父继续）
- **集成测试**（重点）：在 `tests/test_fork_pause_resume.py` 用 FakeLLM 模拟：
  1. 父调 fork → child 调 AskUserQuestion → 父 loop 返回 paused，registry 有 1 条
  2. 用户答 → child 从暂停点继续（FakeLLM 让它直接完成）→ 父收到 fork ToolResult 继续 → 完成
  3. 多轮问答：child 再次 AskUserQuestion → registry 更新 → 再次答 → child 完成 → 父继续
  4. 并发保护：child 未答时发新 `chat:send` 返回错误
- **流式/历史一致性**：测用同一个 session 的流式事件和 REST 历史渲染出的 TurnProjection 列表结构相同（只 LLM token 聚合差异）
- **UI 冒烟**：手动在 web 上触发 child AskUserQuestion，验证卡片带"子智能体「XXX」在等待回答"文案

## 5. 风险与权衡

- **in-memory registry 的丢失风险**：进程重启期间用户回答会失败。决策：接受，后续优化。
- **tool_registry 重建可能与 child 初始工具集不一致**：mitigation = 记录 subset 参数 + 保证 parent registry 在 pause 窗口内不变（当前架构没有动态改 registry 的路径，安全）。
- **parent history 快照占内存**：一次 fork 拍一次快照，长 session 下多次 fork 可能占内存。可接受。
- **multi-fork 场景**（父并发发起多个 fork）：当前架构 fork 工具是同步 await，不会并发。不是问题。

## 6. 不在本次范围

- 任意深度嵌套（D-01 排除）
- 进程重启后的 resume 恢复
- child 工具集包含 fork:Agent（仍然禁止 child 再 fork）
