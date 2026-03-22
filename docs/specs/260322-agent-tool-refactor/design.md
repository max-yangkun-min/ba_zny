# 技术设计

## 架构概览

本次重构涉及 4 层改动，核心变更在 `fork.py`，其余为事件名/工具名的同步更新。

```mermaid
graph TD
    A[fork.py - Agent 工具定义 + 实现] --> B[tools.py - BgTaskOutput/BgTaskStop 改名]
    A --> C[events - agent:start/agent:end]
    C --> D[tui/app.py - 事件监听]
    C --> E[web/socket.ts - 事件监听]
    C --> F[pi-prototype/bridge.ts - 事件映射]
    B --> G[tui/event_bridge.py - 工具名映射]
    B --> H[web/ToolCallBlock.tsx - 工具名映射]
```

## 需要修改的文件清单

| 文件 | 改动内容 |
|------|----------|
| `core/src/blade_agent/core/executor/fork.py` | Agent 参数重构、子工具集调整、事件改名、`_build_summary_message` 适配 |
| `core/src/blade_agent/core/executor/tools.py` | TaskOutput→BgTaskOutput, TaskStop→BgTaskStop |
| `tui/src/blade_agent/tui/app.py` | `skill:start/end` → `agent:start/end`，显示 description |
| `tui/src/blade_agent/tui/event_bridge.py` | TaskOutput→BgTaskOutput, TaskStop→BgTaskStop |
| `web/packages/core/src/api/socket.ts` | `skill:start/end` → `agent:start/end`，更新类型 |
| `web/packages/core/src/components/chat/ToolCallBlock.tsx` | TaskOutput→BgTaskOutput, TaskStop→BgTaskStop |
| `pi-prototype/src/server/bridge.ts` | 事件映射更新 |
| `pi-prototype/src/__tests__/server-socket.test.ts` | 事件名更新 |

## 关键设计决策

### 1. fork_impl 分支：有/无 skill_id

```python
async def fork_impl(args, parent_history):
    skill_id = args.get("skill_id", "")
    prompt = args["prompt"]
    description = args.get("description", "")

    if skill_id:
        # 有技能：解析 skill → 加载 SKILL.md → 连接 MCP → 注入技能上下文
        # （与当前逻辑一致）
    else:
        # 无技能：跳过技能解析，无 MCP 工具，无 SKILL.md 注入
        # child_messages 只包含 prompt 构建的 summary_msg
```

### 2. 子智能体工具集构建

不管有无 skill_id，子智能体的基础工具集固定为：

```python
# 基础工具（始终有）
builtin_defs = make_builtin_tools(..., exclude={"AskUserQuestion"})  # Read, Write, Edit
skill_search_defs = make_skill_search_tools(registry)                # SearchSkills, GetSkillContent
skill_tool_defs = make_skill_tool_tools(registry, ...)               # ListSkillTools, RunSkillTool
bash_def = make_bash_tools(bg_manager, ...)[0][0:1]                  # 只取 Bash，排除 BgTaskOutput/BgTaskStop

# 可选工具（仅当有 skill_id）
mcp_tool_defs  # 技能特定的 MCP 工具
```

注意：`make_bash_tools` 返回 3 个工具 [Bash, BgTaskOutput, BgTaskStop]，子智能体只取 Bash。最简实现：直接从返回的 tool_defs 列表中过滤掉 BgTaskOutput 和 BgTaskStop，从 tool_impls dict 中也移除对应 key。

### 3. `_build_summary_message` 适配

- `task` 参数名改为 `prompt`
- `skill_id` 可选：有时显示"你被派生出来执行技能 [skill_id]"，无时显示"你被派生出来完成以下任务"
- 始终包含 prompt 作为任务说明

### 4. fork_loop_name 生成

当前：`f"{skill_id}:{uuid.uuid4().hex[:6]}"`
改为：`f"{skill_id or 'agent'}:{uuid.uuid4().hex[:6]}"`

## 测试策略

通过 TUI 手动测试：
1. 带 skill_id 的 Agent 调用（回归验证）
2. 不带 skill_id 的 Agent 调用（新功能验证）
3. 检查 TUI 中 agent:start/agent:end 事件显示是否正常
