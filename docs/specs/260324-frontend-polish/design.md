# 技术设计文档

## 架构概览

三个需求均为前端改进，其中需求 3（树状展示）需要后端配合：传递 tool_call_id、历史 API 返回子智能体数据。

```mermaid
graph TD
    subgraph Backend["后端修改"]
        A[agent_loop.py] -->|传递 tool_call_id| B[fork.py]
        B -->|agent:start 携带 tool_call_id| C[SocketBridge]
        D[session.py] -->|build_ui_context 合并子智能体| E["GET /api/sessions/{id}/messages"]
    end

    subgraph Frontend["前端修改"]
        F[socket.ts] -->|agent:start/end 事件| G[chat-store.ts]
        G -->|agentLoops 映射| H[MessageList.tsx]
        H --> I[AgentLoopBlock 新组件]
        H --> J[ToolCallBlock.tsx]
        K[SkillStatusBar] --> L[ChatView.tsx]
    end
```

---

## 需求 1 - Skill Registry 状态展示（#202）

### 方案

复用现有 `GET /api/skills` 接口和 `useSkills()` hook。不新增 store，避免数据源重复（Codex review #2.4）。

### 需要修改的文件

| 文件 | 修改内容 |
|------|----------|
| `web/packages/core/src/components/chat/SkillStatusBar.tsx` | **新建**，展示连接状态和技能数量 |
| `web/packages/core/src/components/chat/ChatView.tsx` | 在 ChatInput 上方插入 SkillStatusBar |
| `web/packages/core/src/hooks/use-skills.ts` | 增强返回值：区分 loading/error/success 三种状态 |

### 实现细节

**useSkills hook 增强：**
```typescript
export function useSkills() {
  const [skills, setSkills] = useState<SkillSummary[]>([])
  const [status, setStatus] = useState<"loading" | "connected" | "error">("loading")

  useEffect(() => {
    listSkills()
      .then((data) => { setSkills(data); setStatus("connected") })
      .catch(() => setStatus("error"))
  }, [])

  return { skills, status, count: skills.length }
}
```

**SkillStatusBar 组件：**
- 复用 `useSkills()` hook 的返回值
- `status === "connected"` 且 `count > 0`：`✓ 已连接 · {count} 个技能`（绿色）
- `status === "connected"` 且 `count === 0`：`✓ 已连接 · 暂无技能`（灰色）——区分空列表和断连（Codex review #1.3）
- `status === "error"`：`○ Skill Registry 未连接`（灰色）
- `status === "loading"`：不显示或显示加载态
- 样式：单行小字提示，不抢占视觉焦点

---

## 需求 2 - Tool Call/Result 合并为统一气泡（#203）

### 问题分析

当前架构中：
- `MessageList` 已在分组前统一过滤 `role: "tool"` 消息（Codex review #2.3 确认），`LoopGroup` 不是根因
- `addPendingToolCall()` 和 `appendToolResult()` 通过 `tool_call_id` 匹配，机制本身正确
- 需要排查的核心问题：`appendToolResult()` 的 `loop_name` 精确匹配在某些场景下找不到对应消息

### 需要修改的文件

| 文件 | 修改内容 |
|------|----------|
| `web/packages/core/src/stores/chat-store.ts` | 修复 `appendToolResult()` 匹配逻辑：精确匹配失败时回退全局搜索 |
| `web/packages/core/src/stores/session-store.ts` | 确保历史加载路径一致 |

### 实现细节

**核心修复：`appendToolResult()` 两阶段搜索**

```typescript
appendToolResult(data: { tool_call_id: string; content: string; loop_name?: string }) {
  const msgs = get().messages[sessionId] ?? []

  // 阶段1: 精确匹配 loop_name
  let found = findToolCallInMessages(msgs, data.tool_call_id, data.loop_name)

  // 阶段2: 回退全局搜索（处理乱序/loop_name 不匹配）
  if (!found) {
    found = findToolCallInMessages(msgs, data.tool_call_id, undefined)
  }

  if (found) {
    // 更新 result + status
  }
}
```

---

## 需求 3 - 多智能体消息树状展示（#204）

### 方案

**核心思路：** 将子智能体的消息从 MessageList 的扁平列表中收起到对应 Agent tool call 的折叠面板内。

### Codex Review 发现的关键问题及对策

| 问题 | 对策 |
|------|------|
| **#2.1 历史 API 不含子智能体数据** | 修改 `build_ui_context()` 合并子智能体 JSONL |
| **#2.2 事件乱序** | 前端对未知 loop_name 的消息先暂存，待 `agent:start` 到达后再归类 |
| **#3.3 `_tool_call_id` 跨层耦合** | 改为在 `agent_loop.py` 的 `_run_fork` 中直接 emit `agent:start`（含 tool_call_id），不污染工具参数 |
| **#1.1 并行流式缓冲互相覆盖** | 改 `streamingText` 为 per-loop_name 结构 |
| **#1.4 递归子智能体** | 本期限制一层嵌套，AgentLoopBlock 内部的 Agent 调用渲染为普通 ToolCallBlock |

### 需要修改的文件

| 文件 | 修改内容 |
|------|----------|
| `core/src/blade_agent/core/executor/agent_loop.py` | `_run_fork` 中 emit `agent:start`（含 tool_call_id 和 loop_name），移除 fork.py 中的 emit |
| `core/src/blade_agent/core/executor/fork.py` | 移除 `agent:start` emit（改由 agent_loop 发出），接收并传出 `fork_loop_name` |
| `core/src/blade_agent/core/session.py` | `build_ui_context()` 合并子智能体 JSONL 数据 |
| `web/packages/core/src/api/socket.ts` | 处理 `agent:start`/`agent:end`，建立映射 |
| `web/packages/core/src/stores/chat-store.ts` | 新增 `agentLoops` 状态；流式缓冲改为 per-loop |
| `web/packages/core/src/components/chat/AgentLoopBlock.tsx` | **新建**，折叠面板组件 |
| `web/packages/core/src/components/chat/ToolCallBlock.tsx` | Agent 工具调用委托 AgentLoopBlock |
| `web/packages/core/src/components/chat/MessageList.tsx` | 过滤已收纳的子智能体消息 |
| `web/packages/core/src/stores/session-store.ts` | 历史加载时重建 `agentLoops` 映射 |

### 实现细节

#### 1. 后端：agent:start 事件携带 tool_call_id

**方案调整（对应 Codex review #3.3）：** 不再注入 `_tool_call_id` 到工具参数。改为在 `agent_loop.py` 的 `_run_fork` 中直接 emit `agent:start`，此处天然拥有 `tc["id"]`。

**agent_loop.py** `_run_fork` 修改：
```python
async def _run_fork(idx: int, tc: dict) -> tuple[int, dict]:
    tc_id = tc["id"]
    fn_args = json.loads(fn_args_raw)

    # 在调用 fork 前 emit agent:start（此处有 tool_call_id）
    # fork_impl 需要返回 loop_name 供 agent:end 使用
    # → 改为让 fork_impl 接受回调或返回 loop_name
    result = await builtin_tools["Agent"](fn_args, history)
    return idx, {"role": "tool", "tool_call_id": tc_id, "content": result}
```

**更优方案：** fork_impl 仍然 emit `agent:start`，但通过独立参数传入 `tool_call_id`，而非污染 args dict：

```python
# agent_loop.py: _run_fork 中
fn_args["_tool_call_id"] = tc_id  # 仍通过 args 传，但 fork_impl 第一步 pop

# fork.py: fork_impl 开头
tool_call_id = args.pop("_tool_call_id", "")
```

**权衡：** 虽然 `_tool_call_id` 是隐式参数，但 fork 调用路径已经是专用的（`_run_fork` 直接调用 `builtin_tools["Agent"]`），且 `args.pop()` 确保不会泄漏到 LLM 上下文。相比重构 fork_impl 签名或拆分 emit 责任，这是最小侵入方案。

#### 2. 后端：历史 API 返回子智能体数据

**session.py** `build_ui_context()` 修改：

```python
def build_ui_context(self, *, include_sub_loops: bool = True) -> list[dict]:
    chain = self._walk_chain(include_sub_loops=include_sub_loops)
    entries_out = [...]  # 现有逻辑

    if include_sub_loops:
        # 加载所有子智能体 JSONL，合并条目
        for agent_id in self.list_subagents():
            sub_log = self.load_subagent(agent_id)
            if sub_log:
                sub_entries = sub_log.build_ui_context(include_sub_loops=False)
                entries_out.extend(sub_entries)

        # 按 timestamp 排序确保时间顺序
        entries_out.sort(key=lambda e: e.get("timestamp", ""))

    return entries_out
```

这样历史 API 返回的数据中包含了子智能体的消息（带 `loop_name`），前端可以用同样的逻辑进行树状分组。

#### 3. 前端 Store：agentLoops 映射

**chat-store.ts** 新增：
```typescript
interface AgentLoopInfo {
  toolCallId: string
  description: string
  status: "running" | "done" | "error"
}

// 新状态
agentLoops: Record<string, Record<string, AgentLoopInfo>>  // sessionId → { loopName → info }

// 新方法
registerAgentLoop(sessionId, loopName, info)
updateAgentLoopStatus(sessionId, loopName, status)
getChildMessages(sessionId, loopName) → MsgInternal[]  // 按 loop_name 过滤
```

**流式缓冲改为 per-loop（对应 Codex review #1.1）：**
```typescript
// 现有（per-session）
streamingText: Record<string, string>

// 改为（per-session-per-loop）
streamingText: Record<string, Record<string, string>>  // sessionId → { loopName → text }
```

#### 4. 前端渲染：AgentLoopBlock 组件

**ToolCallBlock.tsx** - 当 `name === "Agent"` 时委托：
```tsx
if (tc.name === "Agent") {
  const desc = safeParseJSON(tc.arguments)?.description ?? "子智能体"
  return <AgentLoopBlock toolCall={tc} description={desc} sessionId={sessionId} />
}
```

**AgentLoopBlock** 组件：
1. 从 `agentLoops[sessionId]` 中通过 `toolCallId === tc.id` 查找对应 `loopName`
2. 从 messages 中过滤出该 `loopName` 的消息
3. 提取所有 tool_calls，默认展示最近 3 个
4. 面板标题：从 `arguments.description` 提取（如"审查代码质量"）
5. 状态徽章：running → 运行中（旋转动画），done → 完成，error → 错误

**事件乱序处理（对应 Codex review #2.2）：**
- 如果 `llm:tool_call:created` 或 `tool:result:done` 携带未知 `loop_name`，先正常存入消息列表
- 当 `agent:start` 到达时注册映射，MessageList 重新计算过滤
- 由于 React 状态更新是批量的，短暂的中间状态不会导致可见闪烁

**MessageList.tsx** - 过滤逻辑：
```tsx
const agentLoopNames = new Set(Object.keys(agentLoops[sessionId] ?? {}))
const visible = messages.filter(
  (msg) =>
    (msg.role !== "tool" || msg.kind === "planning_enter" || msg.kind === "planning_exit") &&
    !agentLoopNames.has(msg.loop_name ?? "root")
)
```

#### 5. 历史加载重建映射

**session-store.ts** 加载历史后，从消息数据重建 `agentLoops`：

```typescript
function rebuildAgentLoops(messages: ChatMessage[]): Record<string, AgentLoopInfo> {
  const loops: Record<string, AgentLoopInfo> = {}
  const loopNames = new Set(messages.map(m => m.loop_name).filter(l => l && l !== "root"))

  for (const msg of messages) {
    if (msg.role !== "assistant" || !msg.tool_calls) continue
    for (const tc of msg.tool_calls) {
      if (tc.name !== "Agent") continue
      const desc = safeParseJSON(tc.arguments)?.description ?? "子智能体"
      // 从子智能体消息中匹配 loop_name
      // 策略：子消息的 loop_name 格式为 "{skill_or_agent}:{uuid}"
      // 通过 tc.id 在 tool result 中找到对应的 loop
      // 或：遍历所有非 root loop_name，匹配 tc.result 中的关键信息
    }
  }

  // 更简单的策略：扫描所有非 root 的 loop_name，它们都是子智能体
  // 通过时间顺序将每个 loop_name 关联到最近的前一个 Agent tool call
  return loops
}
```

**更可靠的策略：** 后端在 `agent:start`/`agent:end` 时将映射关系写入主 session JSONL 作为特殊 entry（kind: "agent_loop"），历史加载时直接读取，无需前端推断。

---

## 测试策略

1. **需求 1**：手动验证 - 启动 server+web，检查 ChatInput 上方是否显示技能数量
2. **需求 2**：手动验证 - 触发工具调用，检查 result 是否合并在同一气泡；检查加载历史时的一致性
3. **需求 3**：手动验证 - 触发多智能体调用，检查嵌套展示；检查并行子智能体；检查历史加载

自动化验证：
- TypeScript 类型检查 (`pnpm typecheck`)
- Biome lint (`pnpm lint`)
- Python ruff lint (`uv run ruff check`)

---

## 安全考虑

- 无新增 API 端点暴露敏感信息
- `_tool_call_id` 通过 `args.pop()` 移除，不泄漏到 LLM 上下文
- 子智能体 JSONL 合并到历史 API 返回值中，不暴露文件系统路径
