# 技术设计

## 架构概览

```mermaid
graph TD
    User([用户]) -->|进入/退出规划模式| Engine
    User -->|发送消息| Engine

    Engine -->|mode=planning| PlanningPath[规划路径]
    Engine -->|mode=executing| ExecutingPath[执行路径]

    PlanningPath --> SP1[PLANNER_SYSTEM_PROMPT]
    PlanningPath --> PT[规划工具集]
    ExecutingPath --> SP2[EXECUTOR_SYSTEM_PROMPT]
    ExecutingPath --> ET[执行工具集]

    SP1 --> AgentLoop
    SP2 --> AgentLoop
    PT --> AgentLoop
    ET --> AgentLoop

    AgentLoop --> EventLog[EventLog 两层历史]
    EventLog -->|build_llm_context| LLM
    EventLog -->|build_ui_context| UI

    subgraph 退出规划模式
        ReadPlan[读取 PLAN.md] --> SyncTask[同步任务]
        SyncTask --> Compact[压缩规划区间]
    end
```

## 一、两层对话历史

### 条目模型（Pydantic）

```python
from pydantic import BaseModel, Field
from typing import Literal, Annotated, Union
from datetime import datetime

class MessageEntry(BaseModel):
    kind: Literal["message"] = "message"
    id: str
    parent_id: str
    timestamp: datetime
    loop_name: str = "root"
    message: dict  # {role, content, tool_calls, ...}

class PlanningEnterEntry(BaseModel):
    kind: Literal["planning_enter"] = "planning_enter"
    id: str
    parent_id: str
    timestamp: datetime

class PlanningExitEntry(BaseModel):
    kind: Literal["planning_exit"] = "planning_exit"
    id: str
    parent_id: str
    timestamp: datetime
    data: dict = {}  # {task_count, ...}

class PlanningSummaryEntry(BaseModel):
    kind: Literal["planning_summary"] = "planning_summary"
    id: str
    parent_id: str
    timestamp: datetime
    message: dict  # {role: "user", content: "<planning-summary>..."}

class ArtifactEntry(BaseModel):
    kind: Literal["artifact"] = "artifact"
    id: str
    parent_id: str
    timestamp: datetime
    data: dict  # {file_path, content_type, title, content}

class CompactionEntry(BaseModel):
    kind: Literal["compaction"] = "compaction"
    id: str
    parent_id: str
    timestamp: datetime
    message: dict  # {role: "user", content: "<summary>..."}

class RewindMarkerEntry(BaseModel):
    kind: Literal["rewind_marker"] = "rewind_marker"
    id: str
    parent_id: str
    timestamp: datetime
    data: dict  # {target_id}

Entry = Annotated[
    Union[
        MessageEntry,
        PlanningEnterEntry,
        PlanningExitEntry,
        PlanningSummaryEntry,
        ArtifactEntry,
        CompactionEntry,
        RewindMarkerEntry,
    ],
    Field(discriminator="kind"),
]
```

### JSONL 序列化

每行一个 `entry.model_dump_json()`。反序列化时通过 `kind` 字段做 discriminated union 解析。

### 过滤规则

| `kind` | `build_llm_context()` | `build_ui_context()` |
|---|---|---|
| `message` | ✅ 包含（跳过已压缩规划区间内的） | ✅ |
| `planning_enter` | ❌ | ✅（渲染为分隔线/标签） |
| `planning_exit` | ❌ | ✅ |
| `planning_summary` | ✅（作为普通消息） | ✅ |
| `artifact` | ❌ | ✅（文件预览卡片） |
| `compaction` | ✅（作为普通消息） | ✅ |
| `rewind_marker` | ❌ | ❌ |

`build_llm_context()` 的核心逻辑：遍历链表，遇到 `planning_enter` 时检查该区间是否已有对应的 `planning_summary`，如果有则跳过区间内所有 `message`，只保留 `planning_summary`。

## 二、模式切换

### Session 状态扩展

在 `Engine` 中新增 `_session_modes: dict[str, Literal["planning", "executing"]]`，默认 `"executing"`。

### `enter_planning_mode(session_id)`

1. 设置 `_session_modes[session_id] = "planning"`
2. 在 EventLog 追加 `PlanningEnterEntry`
3. emit `planning:enter` 事件

### `exit_planning_mode(session_id)`

1. 读取 `PLAN.md`，调用 `TaskTracker.load_from_plan_markdown()` 解析
2. 如果已有任务 → 使用合并逻辑（复用现有 `sync_plan_task` 中的 LLM 匹配）
3. 如果无已有任务 → 直接创建
4. 压缩规划区间（见下文）
5. 在 EventLog 追加 `PlanningExitEntry` + `PlanningSummaryEntry`
6. 设置 `_session_modes[session_id] = "executing"`
7. emit `planning:exit` 事件

### `chat()` 中的模式分发

```python
mode = self._session_modes.get(session_id, "executing")

if mode == "planning":
    system_prompt = PLANNER_SYSTEM_PROMPT
    tool_defs, builtin_impls = self._make_planning_tools(session_id, ...)
else:
    system_prompt = build_system_prompt(matched_skills_info)
    tool_defs, builtin_impls = self._make_executing_tools(session_id, ...)
```

## 三、工具集组装

### `_make_planning_tools()` → 规划工具集

```python
def _make_planning_tools(self, session_id, sandbox, ...):
    # 1. 技能搜索工具（从 planner.py 提取为独立工厂）
    skill_defs, skill_impls = make_skill_search_tools(self._registry)

    # 2. 受限的 builtin 工具
    builtin_defs, builtin_impls = make_builtin_tools(
        ..., exclude={"Edit"}  # 不需要 Edit
    )
    # 包装 Write 为受限版本
    original_write = builtin_impls["Write"]
    builtin_impls["Write"] = _restricted_write(original_write, allowed={"PLAN.md", "findings.md"})

    return skill_defs + builtin_defs, {**skill_impls, **builtin_impls}
```

### `_make_executing_tools()` → 执行工具集

```python
def _make_executing_tools(self, session_id, sandbox, ...):
    # 现有全部工具
    builtin_defs, builtin_impls = make_builtin_tools(...)
    fork_def, fork_impl = make_fork_impl(...)
    task_defs, task_impls = make_task_tools(...)
    bash_defs, bash_impls = make_bash_tools(...)

    # 新增：技能搜索工具
    skill_defs, skill_impls = make_skill_search_tools(self._registry)

    all_defs = [fork_def] + task_defs + bash_defs + builtin_defs + skill_defs
    all_impls = {
        "Agent": fork_impl,
        **task_impls, **bash_impls, **builtin_impls, **skill_impls,
    }
    # 注意：不再包含 plan、sync_plan_task
    return all_defs, all_impls
```

### `make_skill_search_tools()` — 新工厂函数

从 `planner/planner.py` 中提取 `search_skills_impl` 和 `get_skill_content_impl` 为独立的工具工厂函数，放在 `executor/tools.py` 中：

```python
def make_skill_search_tools(
    registry: SkillRegistry,
) -> tuple[list[ToolDef], dict[str, Any]]:
    """Create search_skills and get_skill_content tools."""
    ...
    return [search_def, content_def], {"search_skills": ..., "get_skill_content": ...}
```

## 四、规划区间压缩

### 压缩策略

```python
def compact_planning_phase(session_id, sandbox, event_log):
    plan_md = (sandbox / "PLAN.md").read_text() if (sandbox / "PLAN.md").exists() else ""
    findings_md = (sandbox / "findings.md").read_text() if (sandbox / "findings.md").exists() else ""

    if plan_md or findings_md:
        parts = []
        if plan_md:
            parts.append(f"## 计划\n{plan_md}")
        if findings_md:
            parts.append(f"## 关键发现\n{findings_md}")
        summary = "\n\n".join(parts)
    else:
        # Fallback: LLM 摘要（复用现有 compaction 逻辑）
        summary = await llm_summarize_planning(planning_messages)

    event_log.append(PlanningSummaryEntry(
        message={"role": "user", "content": f"<planning-summary>\n{summary}\n</planning-summary>"}
    ))
```

### 与通用 compaction 的关系

- 规划压缩：退出规划模式时触发，精准压缩规划区间
- 通用 compaction：token 超限时触发，压缩最早的消息（保持现有逻辑不变）
- 两者互不冲突，可以叠加

## 五、系统提示词

### PLANNER_SYSTEM_PROMPT

```
你是一个需求分析和规划专家。你的目标是理解用户需求、搜索匹配的技能、制定执行计划。

## 行为约束

- 你只负责分析和规划，不执行任何修改操作
- 通过 search_skills 搜索相关技能，通过 get_skill_content 深入了解技能能力
- 通过 Read 了解工作区现有文件和上下文
- 将最终计划写入 PLAN.md，关键发现写入 findings.md
- 如果需求不清晰，用 AskUserQuestion 向用户提问

## 工作流程

1. 分析用户意图，明确目标和约束
2. 使用 search_skills 搜索候选技能
3. 使用 get_skill_content 深入了解关键技能的能力和限制
4. 将搜索过程中的关键发现写入 findings.md
5. 制定计划并写入 PLAN.md

## PLAN.md 格式

- [ ] [步骤描述] (技能名称)
- [ ] [步骤描述] (无)
```

### EXECUTOR_SYSTEM_PROMPT 调整

移除现有提示词中关于 `plan` 工具的引导（"多个技能协作 -> plan 生成规划"），改为：

```
## 工作流程

1. 理解用户意图，参考 <available_skills> 了解候选技能
2. 如果需要搜索更多技能，使用 search_skills 和 get_skill_content
3. 使用 Agent 执行各技能，TaskUpdate 追踪状态
4. 全部完成后，汇总结果回复用户
```

## 六、事件系统扩展

新增事件类型：

| 事件 | payload | 触发时机 |
|---|---|---|
| `planning:enter` | `{session_id}` | 进入规划模式 |
| `planning:exit` | `{session_id, task_count}` | 退出规划模式 |

## 七、Server 层变更

### 新增 REST API

```
POST /api/sessions/{session_id}/planning/enter
POST /api/sessions/{session_id}/planning/exit
GET  /api/sessions/{session_id}/mode  → {"mode": "planning" | "executing"}
```

### Socket.IO 事件

```
planning:enter  → {session_id}
planning:exit   → {session_id, task_count, summary}
```

## 八、测试策略

- 单元测试：Entry Pydantic 模型序列化/反序列化
- 单元测试：`build_llm_context()` 过滤逻辑（含规划区间压缩）
- 单元测试：受限 Write 白名单校验
- 集成测试：进入规划模式 → 多轮对话 → 退出 → 验证任务创建和上下文压缩
- 集成测试：多次进出规划模式 → 验证任务合并
