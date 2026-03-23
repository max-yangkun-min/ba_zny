# 技术设计文档

## 架构概览

本次重构涉及 4 个变更域，全部在 Python 后端（core/tui/server）完成，前端后续调整。

```mermaid
graph TD
    subgraph "变更域"
        A[子智能体交互] --> A1[AskUserQuestion 阻塞式实现]
        A --> A2[新增 FinishTask 工具]
        A --> A3[修改 agent_loop 退出逻辑]

        B[技能系统简化] --> B1[删除 SkillType 枚举]
        B --> B2[删除 context 字段]
        B --> B3[统一搜索结果格式]

        C[删除 TaskManager] --> C1[删除 TaskTracker 类]
        C --> C2[删除 Task 工具]
        C --> C3[清理 Engine 引用]
        C --> C4[清理 agent_loop 引用]

        D[提示词更新] --> D1[子智能体系统提示词]
        D --> D2[主智能体系统提示词]
        D --> D3[规划模式提示词]
    end
```

## 需要修改的文件清单

### Core 模块

| 文件 | 变更类型 | 说明 |
|------|---------|------|
| `core/src/blade_agent/core/executor/fork.py` | 修改 | AskUserQuestion 阻塞式重试循环、FinishTask 结果提取、`require_tool_exit=True` |
| `core/src/blade_agent/core/executor/tools.py` | 修改 | 新增 `make_finish_task_tool()`、删除 `make_task_tools()` 和 `make_sync_plan_tool()`、更新系统提示词、修改 SearchSkills 返回格式 |
| `core/src/blade_agent/core/executor/agent_loop.py` | 修改 | 支持 `require_tool_exit` 模式、连续纯文本安全限制、删除 task_tracker 参数和 reminder 注入 |
| `core/src/blade_agent/core/executor/tasks.py` | 修改 | 保留 `validate_plan_yaml` 等规划模式函数，删除 `TaskTracker`/`Task`/`TaskStatus` |
| `core/src/blade_agent/core/skill_registry.py` | 修改 | 删除 `SkillType` 枚举、`SkillMeta.type/context` 字段、搜索结果类型分组 |
| `core/src/blade_agent/core/engine.py` | 修改 | 删除 task 相关所有代码、exit_planning_mode 简化 |
| `core/src/blade_agent/core/hooks.py` | 修改 | `HookContext` 删除 `task_tracker` 字段 |

### Server 模块

| 文件 | 变更类型 | 说明 |
|------|---------|------|
| `server/src/blade_agent/server/routes/tasks.py` | 删除 | 整个文件删除 |
| `server/src/blade_agent/server/app.py` | 修改 | 移除 task 路由注册 |
| `server/src/blade_agent/server/bridge.py` | 修改 | 移除 task 事件转发 |
| `server/src/blade_agent/server/routes/sessions.py` | 修改 | 移除 task 相关引用 |

### TUI 模块

| 文件 | 变更类型 | 说明 |
|------|---------|------|
| TUI 相关文件 | 检查 | 移除 task 事件处理代码 |

## 详细设计

### 1. 子智能体 AskUserQuestion：阻塞式实现

> **Codex 审查指出的核心问题**: 当前 `fork_impl()` 是同步等待子智能体完成的单次调用。如果子智能体的 agent_loop 因 AskUserQuestion 暂停，fork_impl 需要处理 pause/resume 协议。

**方案**: fork_impl 内部实现**重试循环**。当子智能体 agent_loop 因 AskUserQuestion 暂停时，fork_impl 不退出，而是：

1. 从 agent_loop 返回的 history 中提取 AskUserQuestion 的 tool result（问题内容）
2. 通过 event_handler 发射 `agent:ask_user` 事件，携带问题数据和 `agent_id`
3. **通过 `asyncio.Future` 阻塞等待用户响应**
4. 用户响应到达后，将响应注入为 follow-up user message
5. 以更新后的 history 重新调用 `agent_loop()`，直到子智能体调用 FinishTask 或达到 max_turns

```python
# fork.py 中的重试循环（伪代码）
while True:
    output, history, turns, pause_tool = await agent_loop(...)

    if pause_tool == "FinishTask":
        # 提取 FinishTask 的 summary 参数作为最终输出
        summary = _extract_finish_task_summary(history)
        return summary

    if pause_tool == "AskUserQuestion":
        # 提取问题内容，发射事件等待用户响应
        question_data = _extract_ask_user_data(history)
        future = asyncio.get_event_loop().create_future()
        pending_questions[agent_id] = future
        emit(event_handler, "agent:ask_user", session_id,
             agent_id=agent_id, question=question_data)
        user_response = await future
        # 注入用户响应并继续
        history.append({"role": "user", "content": user_response})
        continue

    # 无 pause_tool（正常完成或 max_turns）
    return output
```

**并发控制**: 使用 `asyncio.Lock` 确保同一时间只有一个子智能体的问题呈现给用户。其他子智能体的 AskUserQuestion 排队等待。

**用户响应路由**: Engine 层新增 `answer_agent_question(session_id, agent_id, response)` 方法，TUI/Web 调用此方法将用户响应路由到正确的 Future。

**事件流**:
```
子智能体 → AskUserQuestion tool → agent_loop pause
→ fork_impl → emit "agent:ask_user" event
→ TUI/Web 显示问题 → 用户回答
→ Engine.answer_agent_question() → resolve Future
→ fork_impl inject response → agent_loop resume
```

### 2. FinishTask 工具

**位置**: `core/src/blade_agent/core/executor/tools.py` 新增 `make_finish_task_tool()`

**工具定义**:
```python
ToolDef(
    name="FinishTask",
    description="完成任务并提交最终总结。调用后立即退出。",
    parameters={
        "type": "object",
        "properties": {
            "summary": {
                "type": "string",
                "description": "任务执行的最终总结",
            },
        },
        "required": ["summary"],
    },
)
```

**退出机制**: FinishTask 加入 `_PAUSE_TOOLS`，调用后 agent_loop 立即退出并返回 `pause_tool="FinishTask"`。fork_impl 检测到后从 history 中提取 FinishTask 的 summary 参数作为最终输出返回给父智能体。

> 注意：FinishTask 仅在子智能体工具集中存在，主智能体的 engine.chat() 永远不会看到它，因此不会与 AskUserQuestion/ExitPlanMode 的 pause 语义混淆。

**summary 校验**: 空字符串返回错误要求重试。超长 summary（>10000 字符）截断并附加警告。

**总结提示词**（参考 compaction.py 的结构化风格，写在子智能体系统提示词中）:

```
完成任务后，你必须调用 FinishTask 工具提交总结。总结内容应包含：

## 结论
任务的最终结果和产出物

## 用户交互
与用户的问答记录摘要（如果有通过 AskUserQuestion 与用户交互）

## 工具调用
关键工具调用及其结果的摘要（文件读写、命令执行等）
```

### 3. 子智能体 agent_loop 退出逻辑修改

**新增参数**: `require_tool_exit: bool = False`

当 `require_tool_exit=True` 时：
- LLM 返回无 tool_calls → **不退出**，继续下一轮循环
- LLM 调用 FinishTask 或 AskUserQuestion → 设置 `pause_tool`，退出
- 达到 max_turns → 仍然退出（安全边界）

**连续纯文本安全限制**（回应 Codex EC-3）:

```python
_MAX_CONSECUTIVE_TEXT_TURNS = 3

if not tool_calls:
    if require_tool_exit:
        consecutive_text_turns += 1
        if consecutive_text_turns >= _MAX_CONSECUTIVE_TEXT_TURNS:
            # 注入强制提醒
            reminder = {
                "role": "user",
                "content": "<system-reminder>你已连续 {} 轮仅输出文本而未调用任何工具。"
                "请调用 FinishTask 提交总结，或调用其他工具继续执行任务。"
                "</system-reminder>".format(consecutive_text_turns),
            }
            history.append(reminder)
        continue
    # 正常退出（主智能体行为不变）
    if hook_runner:
        ...
    break
```

调用任何工具后重置 `consecutive_text_turns = 0`。

### 4. 子智能体工具集变更

**当前** (`fork.py` 第 31 行):
```python
_FILTERED_TOOLS = {"plan", "confirm_plan", "ExitPlanMode", "AskUserQuestion"}
```

**变更后**:
```python
_FILTERED_TOOLS = {"plan", "confirm_plan", "ExitPlanMode"}
```

子智能体工具集 = 父工具集 - `_FILTERED_TOOLS` - `Agent` - `BgTask*` + `FinishTask`

AskUserQuestion 不再被过滤（恢复到子智能体工具集中）。FinishTask 由 `make_finish_task_tool()` 创建，在 fork_impl 中注入。

### 5. 技能系统简化

**skill_registry.py**:
- 删除 `SkillType` 枚举
- `SkillMeta` 删除 `type` 和 `context` 字段
- 删除 `Command = SkillMeta` 和 `Skill = SkillMeta` 类型别名
- `_scan()` 中不再根据 `commands/` 或 `COMMAND.md` 设置类型
- `_extract_skill_meta_from_content()` 不再提取 `context` 字段，返回 `(name, description)` 二元组
- `search()` 方法删除 `max_commands`/`max_skills` 参数，统一返回 `top_k` 个结果，不分组

**tools.py (SearchSkills)**:
- 返回结果删除 `type` 和 `context` 字段，只保留 `name` 和 `description`
- 工具描述更新为 "根据关键字语义搜索技能"（删除 Command/Skill 分类描述）

### 6. 删除 TaskManager

**tasks.py**: 删除 `TaskStatus`、`Task`、`TaskTracker` 类。保留 `validate_plan_yaml()`、`_extract_execution_steps()`、`_check_no_circular_refs()` 和相关辅助函数（规划模式的 PLAN.yaml 校验仍需要）。

**tools.py**: 删除 `make_task_tools()` 和 `make_sync_plan_tool()`（含 `_SYNC_PLAN_SYSTEM`、`_SYNC_PLAN_USER`、`_SYNC_MATCH_TOOL`）。

**engine.py**:
- 删除 `_task_trackers` 字典及 `_get_task_tracker()` 方法
- 删除 `get_tasks()` 方法
- `chat()` 中删除 task_defs/task_impls 的创建和注入
- `chat()` 中 `agent_loop()` 调用删除 `task_tracker` 参数
- `exit_planning_mode()` 中删除 task sync 逻辑（仅保留 PLAN.yaml 读取和 summary 生成）
- `_build_plan_summary()` 简化：直接用 `_extract_execution_steps()` 解析 YAML，不再依赖 TaskTracker
- HookContext 创建时删除 `task_tracker` 参数

**agent_loop.py**:
- 删除 `task_tracker` 参数
- 删除 `_maybe_inject_reminder()` 函数
- 删除 tool result 中的 reminder 注入逻辑

**hooks.py**: `HookContext.task_tracker` 字段删除（项目未发布，无需向后兼容）。

**server routes/tasks.py**: 整个文件删除。app.py 中移除路由注册。

**TUI**: 删除 `task:updated`/`task:synced` 事件处理代码。

### 7. 系统提示词更新

**EXECUTOR_SYSTEM_PROMPT** (主智能体):
- 删除 "任务追踪由你负责，子智能体不创建或更新任务"
- 删除 "技能执行策略" 中关于 `context: fork` 和 Command/Skill 类型的指导
- 删除 "使用 TaskUpdate 追踪状态"
- 简化为：理解意图 → 探索技能 → 决定 fork 或 inline → 汇总结果

**CHILD_SYSTEM_PROMPT** 和 **CHILD_GENERIC_SYSTEM_PROMPT** (子智能体):
- 添加 FinishTask 使用要求和总结格式指导
- 添加 AskUserQuestion 使用说明（可以向用户提问澄清需求）
- 删除 "不要中断" 的限制
- 明确：**必须**调用 FinishTask 退出，纯文本输出不会结束任务

**PLANNING_MODE_CONSTRAINT**:
- 删除 Command/Skill 类型区分
- 方案 A/B 的区分改为基于"技能驱动 vs 自主规划"而非"Command vs Skill"

### 8. Engine 层新增接口

```python
class Engine:
    # 新增：子智能体问题响应路由
    _pending_agent_questions: dict[str, asyncio.Future]  # agent_id -> Future

    def answer_agent_question(self, session_id: str, agent_id: str, response: str) -> None:
        """Route user response to a pending sub-agent question."""
        future = self._pending_agent_questions.pop(agent_id, None)
        if future and not future.done():
            future.set_result(response)
```

fork_impl 需要访问 Engine 的 `_pending_agent_questions`。通过闭包传递引用或将其作为参数传入 `make_fork_impl()`。

## 测试策略

- 运行现有 pytest，删除或更新涉及 TaskTracker/task tools/task events 的测试
- 新增 FinishTask 工具的单元测试
- 新增 `require_tool_exit` 模式的 agent_loop 测试（验证纯文本不退出、连续文本提醒）
- 新增子智能体 AskUserQuestion 阻塞式交互的集成测试
- TUI 手动测试：子智能体 AskUserQuestion → 用户回答 → FinishTask 退出

## 安全考虑

- FinishTask 只在子智能体可用，主智能体不应有此工具
- AskUserQuestion 在子智能体中恢复后，子智能体可直接面向用户——这是预期行为
- 子智能体并发 AskUserQuestion 通过 Lock 串行化，避免用户混淆
- summary 长度限制防止上下文膨胀
- 删除 TaskManager 不影响安全性
