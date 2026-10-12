> 会话模板机制及旧字段已退出；本文相关描述仅为历史设计，当前身份与升级方案见 [退出设计](../261012-remove-session-template-fields/design.md)。

# 技术设计：Mode + SessionTemplate 架构重构

## 架构概览

将当前散落在 `ModePolicy`、`entry_types`、`PromptBuilder` (8 层 priority)、`chat.py` (三层工具过滤) 中的逻辑，收敛为两个正交概念：

```
SessionTemplate (创建时确定，不变)
  + ModeSpec (运行时可切换)
  → chat() 合成后传入 agent_loop()
```

## 核心数据结构

### 枚举定义

```python
# host/src/blade_agent/host/sessions/templates.py (新建)
from enum import StrEnum

class TemplateId(StrEnum):
    DEFAULT = "default"
    SKILL_EDITOR_IMPORT_DELIVERABLES = "skill_editor_import_deliverables"
    SKILL_EDITOR_IMPORT_DOCUMENT = "skill_editor_import_document"
    SKILL_EDITOR_EXTRACT_HISTORY = "skill_editor_extract_history"
    SKILL_EDITOR_CREATE_SCRATCH = "skill_editor_create_scratch"

class ModeId(StrEnum):
    PLANNING = "planning"
    EXECUTING = "executing"
```

### SessionTemplate

```python
# host/src/blade_agent/host/sessions/templates.py
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

@dataclass(frozen=True, slots=True)
class SessionTemplate:
    id: TemplateId
    title: str
    default_mode: ModeId = ModeId.EXECUTING
    skill_ids: tuple[str, ...] = ()
    extra_tools: frozenset[str] = frozenset()     # 模板额外解锁的工具（runtime name）
    prompt: str = ""                               # 模板专属 system prompt 段落
    init_session: Callable[[Path], None] | None = None  # session 目录初始化钩子
```

> **D-07 补充**：`extra_tools` 解决 Codex 审查中的 "模板级工具能力" 问题。
> `extract_history` 模板通过 `extra_tools` 解锁 `ListSessions/GetSessionHistory`，
> 其他模板不可见这两个工具。最终工具集 = `mode.tool_filter` 过滤后 ∪ `template.extra_tools`。

### ModeSpec + ToolFilter

```python
# host/src/blade_agent/host/sessions/modes.py (重写)
from dataclasses import dataclass, field

@dataclass(frozen=True, slots=True)
class ToolFilter:
    """工具过滤规则。include_names 为 None 表示全部可用。"""
    include_names: frozenset[str] | None = None   # 白名单（runtime name）
    exclude_names: frozenset[str] = frozenset()    # 黑名单

@dataclass(frozen=True, slots=True)
class ModeSpec:
    id: ModeId
    title: str
    prompt: str = ""                              # mode 专属 system prompt 段落
    tool_filter: ToolFilter = field(default_factory=ToolFilter)
    model_override: str | None = None
    pause_on_tools: frozenset[str] = frozenset()
    max_turns: int = 100
```

### 内置定义

```python
# host/src/blade_agent/host/sessions/modes.py
MODES: dict[ModeId, ModeSpec] = {
    ModeId.PLANNING: ModeSpec(
        id=ModeId.PLANNING,
        title="规划模式",
        prompt=PLANNING_MODE_PROMPT,  # 原 PLANNING_MODE_CONSTRAINT 内容
        tool_filter=ToolFilter(
            include_names=frozenset({
                "builtin:AskUserQuestion",
                "builtin:ExitPlanMode",
                "file_ops:Read",
                "file_ops:Write",
                "file_ops:Ls",
                "file_ops:Grep",
                "skill:SearchSkills",
                "skill:GetSkillContent",
            }),
        ),
        pause_on_tools=frozenset({"builtin:AskUserQuestion", "builtin:ExitPlanMode"}),
    ),
    ModeId.EXECUTING: ModeSpec(
        id=ModeId.EXECUTING,
        title="执行模式",
        pause_on_tools=frozenset({"builtin:AskUserQuestion"}),
    ),
}

# host/src/blade_agent/host/sessions/templates.py
TEMPLATES: dict[TemplateId, SessionTemplate] = {
    TemplateId.DEFAULT: SessionTemplate(
        id=TemplateId.DEFAULT,
        title="默认对话",
    ),
    TemplateId.SKILL_EDITOR_IMPORT_DELIVERABLES: SessionTemplate(
        id=TemplateId.SKILL_EDITOR_IMPORT_DELIVERABLES,
        title="从业务交付物导入",
        prompt=_SKILL_EDITOR_IMPORT_DELIVERABLES_PROMPT,
        init_session=init_skill_editor_workspace,
    ),
    TemplateId.SKILL_EDITOR_IMPORT_DOCUMENT: SessionTemplate(
        id=TemplateId.SKILL_EDITOR_IMPORT_DOCUMENT,
        title="从流程文档导入",
        prompt=_SKILL_EDITOR_IMPORT_DOCUMENT_PROMPT,
        init_session=init_skill_editor_workspace,
    ),
    TemplateId.SKILL_EDITOR_EXTRACT_HISTORY: SessionTemplate(
        id=TemplateId.SKILL_EDITOR_EXTRACT_HISTORY,
        title="从历史协作提炼",
        prompt=_SKILL_EDITOR_EXTRACT_HISTORY_PROMPT,
        extra_tools=frozenset({"builtin:ListSessions", "builtin:GetSessionHistory"}),
        init_session=init_skill_editor_workspace,
    ),
    TemplateId.SKILL_EDITOR_CREATE_SCRATCH: SessionTemplate(
        id=TemplateId.SKILL_EDITOR_CREATE_SCRATCH,
        title="从零开始创建",
        prompt=_SKILL_EDITOR_CREATE_SCRATCH_PROMPT,
        init_session=init_skill_editor_workspace,
    ),
}
```

## 链路设计

### Session 创建

```python
# engine.py create_session() 简化后
def create_session(
    self,
    intent: str = "",
    *,
    user_id: str | None = None,
    template_id: TemplateId = TemplateId.DEFAULT,
    model: str | None = None,
) -> str:
    template = TEMPLATES[template_id]
    session_id = short_session_id()

    self._session_manager.create_session(
        session_id, intent,
        user_id=user_id,
        template_id=template_id,
        model=model,
    )

    session_dir = self._session_manager.session_dir(session_id)
    history = self._session_manager.history_store(session_id)

    # 1. 同步 builtin skills（仅创建时一次）
    sync_builtin_skills(session_dir)

    # 2. 按 template 预加载技能
    if template.skill_ids:
        sync_selected_skills(session_dir, template.skill_ids)

    # 3. 调 template 初始化钩子
    if template.init_session:
        template.init_session(session_dir)

    # 4. 写入初始 mode（若非默认 executing）
    if template.default_mode != ModeId.EXECUTING:
        history.append({
            "kind": "mode_change",
            "loop_name": "root",
            "data": {"from": ModeId.EXECUTING, "to": template.default_mode},
        })

    return session_id
```

### Mode 切换

```python
# engine.py — 统一的 switch_mode()，替代 enter_planning_mode + exit_planning_mode
def switch_mode(
    self,
    session_id: str,
    target_mode: ModeId,
    *,
    event_handler: EventHandler | None = None,
) -> None:
    current_mode = self.get_mode(session_id)
    if current_mode == target_mode:
        return

    history = self._session_manager.history_store(session_id)

    # planning → 其他：先执行 plan 收尾逻辑（plan_status、planning_summary）
    if current_mode == ModeId.PLANNING:
        self._finalize_planning(session_id, history, event_handler)

    # 写入通用 mode_change 事件
    history.append({
        "kind": "mode_change",
        "loop_name": "root",
        "data": {"from": current_mode, "to": target_mode},
    })

    emit(event_handler, "mode:change", session_id,
         loop_name="root", from_mode=current_mode, to_mode=target_mode)

async def _finalize_planning(self, session_id, history, event_handler):
    """原 exit_planning_mode 的业务逻辑：读 PLAN.yaml、提取 tasks、写 summary"""
    # ... 保持现有逻辑不变
```

### ModeManager 简化

```python
# modes.py — ModeManager 只做两件事
class ModeManager:
    def get_mode(self, history: HistoryStore, branch_tip: str | None = None) -> ModeId:
        """从历史中最后一条 mode_change 事件推导当前 mode。"""
        current = ModeId.EXECUTING
        for entry in history.entries(branch_tip=branch_tip):
            kind = entry.get("kind")
            if kind == "mode_change":
                current = ModeId(entry["data"]["to"])
            elif kind == "planning_enter":    # 向后兼容旧事件
                current = ModeId.PLANNING
            elif kind == "planning_exit":     # 向后兼容旧事件
                current = ModeId.EXECUTING
        return current

    def get_spec(self, mode: ModeId) -> ModeSpec:
        return MODES[mode]
```

### chat() 链路

```python
# chat.py _run_chat() 简化后的核心逻辑
async def _run_chat(self, session_id, message, ...):
    session_info = self._session_manager.index.get(session_id)
    template = TEMPLATES[TemplateId(session_info.template_id)]
    mode_id = self._mode_manager.get_mode(history, branch_tip)
    mode = self._mode_manager.get_spec(mode_id)

    # 1. 工具过滤 — 唯一一层，合并 mode filter + template extra_tools
    mode_registry = self._build_mode_tool_registry(
        self._tool_registry, mode.tool_filter, template.extra_tools
    )

    # 2. prompt 拼装 — 固定顺序
    prompt_result = self._build_prompt(
        template=template,
        mode=mode,
        session_skills=session_skills,
        memory=memory,
    )

    # 3. agent_loop — 不再传 allowed_tools
    result = await agent_loop(
        llm=self._llm,
        llm_config=LLMRequestConfig(model=mode.model_override or default_model),
        system_prompt=prompt_result.system_prompt,
        history=llm_history,
        tool_specs=mode_registry.to_llm_schema(),
        call_tool=mode_registry.call_tool,
        resolve_tool_name=mode_registry.resolve_from_llm,
        context=ToolCallContext(session_id=session_id, mode=mode_id, ...),
        pause_on_tools=mode.pause_on_tools,
        max_turns=mode.max_turns,
        # allowed_tools 参数删除
    )

def _build_mode_tool_registry(
    self, registry, tool_filter: ToolFilter, extra_tools: frozenset[str]
) -> ToolRegistry:
    """合并 mode 的 tool_filter 和 template 的 extra_tools，生成 scoped registry。"""
    if tool_filter.include_names is None and not tool_filter.exclude_names:
        # executing mode 全量可用 + extra_tools（已包含，无需操作）
        return registry
    # 计算 exclude set
    all_names = set(registry.list_runtime_names())
    allowed = set(extra_tools)
    if tool_filter.include_names is not None:
        allowed.update(tool_filter.include_names)
    allowed -= set(tool_filter.exclude_names)
    exclude = all_names - allowed
    return registry.subset(exclude_tools=exclude or None)
```

### Prompt 拼装简化

```python
# prompt.py — 从 8 层 priority 改为固定顺序拼接
@dataclass(frozen=True, slots=True)
class PromptBuildResult:
    system_prompt: str
    user_message_injections: tuple[str, ...]

def build_prompt(
    self,
    *,
    template: SessionTemplate,
    mode: ModeSpec,
    session_skills: list[SkillMeta],
    memory: str,
    auto_search_results: list | None = None,
) -> PromptBuildResult:
    # System prompt: 固定顺序
    system_parts = [
        self._base_prompt,                        # 全局基础（稳定）
        template.prompt,                           # 模板专属（稳定）
        self._build_tool_guidance(),               # 工具使用指南（稳定）
        self._build_skills_prompt(session_skills), # 已加载技能列表
        memory,                                    # 记忆
    ]
    system_prompt = "\n\n".join(p for p in system_parts if p and p.strip())

    # User message 注入: 每轮变化的内容
    user_injections = []
    if mode.prompt:
        user_injections.append(f"<system-reminder>\n{mode.prompt}\n</system-reminder>")
    user_injections.append(self._build_date_reminder())
    if auto_search_results:
        user_injections.append(self._build_auto_search_reminder(auto_search_results))

    return PromptBuildResult(
        system_prompt=system_prompt,
        user_message_injections=tuple(i for i in user_injections if i),
    )
```

> **关于 cacheable/transient 语义**（回应 Codex Minor 审查意见）：
>
> 当前实现的 `stable_prefix_length` 和 `cacheable` 标记从未被 LLM 调用层实际使用（OpenRouter/MiniMax 等均不支持 Anthropic 风格的 prefix caching）。因此本次有意放弃这套机制。
>
> 但 **transient 语义保留**：`mode.prompt`、`date_reminder`、`auto_search` 仍然作为 `user_message_injections` 注入到 user message 中（而非 system prompt），这样 mode 切换时不会影响 system prompt 的稳定性。如果未来需要 prefix caching，可以直接基于"system_prompt 部分不变，user injection 部分可变"的分界实现，不需要恢复 priority 系统。

## 需要修改/新建的文件

### 后端

| 文件 | 操作 | 说明 |
|------|------|------|
| `host/sessions/templates.py` | **新建** | TemplateId 枚举、SessionTemplate 定义、TEMPLATES 字典、init_skill_editor_workspace、skill editor prompt 文案 |
| `host/sessions/modes.py` | **重写** | ModeId 枚举、ToolFilter、ModeSpec、MODES 字典、ModeManager 简化、PLANNING_MODE_PROMPT |
| `host/sessions/entry_types.py` | **删除** | 完全移除 |
| `host/sessions/index.py` | 修改 | `entry_type` → `template_id`，SQLite 列迁移（见下方迁移方案） |
| `host/sessions/manager.py` | 修改 | `create()` 参数 `entry_type` → `template_id` |
| `host/sessions/__init__.py` | 修改 | 导出更新 |
| `host/sessions/context.py` | 修改 | `build_llm_context` 规划边界识别适配 `mode_change` + 兼容旧格式（见下方） |
| `host/engine.py` | 修改 | `create_session` 使用 template + 写初始 mode_change、`switch_mode` 替代 enter/exit、删除 `_initialize_skill_editor_session`、`chat()` 删除每次 `sync_builtin_skills` |
| `host/_engine_helpers.py` | 修改 | `sync_builtin_skills` 只在创建时调用 |
| `host/orchestrator/chat.py` | 修改 | 删除 entry_type 特判、工具过滤合并 mode + template、不再传 allowed_tools |
| `host/orchestrator/prompt.py` | **重写** | 删除 PromptLayer/priority/stable_prefix_length、改为固定顺序拼接、删除 `build_skill_editor_guidance`/`build_mode_constraint` |
| `host/projections/builder.py` | 修改 | `planning:enter/exit` → `mode:change` 事件处理、`from_history` 兼容新旧格式 |
| `host/projections/types.py` | 修改 | ContentBlockType 新增 `mode_change`，保留 `planning_enter/planning_exit`（向后兼容解析） |
| `host/tool_host/file_ops.py` | 微调 | `context.mode` 已是字符串，StrEnum 直接比较兼容 |
| `host/tool_host/fork.py` | **修改** | 子 agent 必须继承父级 mode_registry（见下方 fork 安全方案） |
| `core/runtime/loop.py` | 修改 | 删除 `allowed_tools` 参数和对应检查逻辑 |
| `server/routes/sessions.py` | 修改 | API 参数 `entry_type` → `template_id`，验证用 TemplateId 枚举 |
| `server/socketio_handlers.py` | 修改 | mode 切换调 `engine.switch_mode()`，事件名 `mode:change` |

### 前端

| 文件 | 操作 | 说明 |
|------|------|------|
| `web/packages/core/src/schemas/projection.ts` | 修改 | ContentBlock type 新增 `mode_change`，保留旧类型（向后兼容） |
| `web/packages/core/src/schemas/session.ts` | 修改 | `entry_type` → `template_id` |
| `web/packages/core/src/api/sessions.ts` | 修改 | API 参数 `entry_type` → `template_id`，`entry_type_prefix` → `template_id_prefix` |
| `web/packages/core/src/api/socket.ts` | 修改 | mode 检测改为 `mode_change` block + 兼容旧 block |
| `web/packages/core/src/stores/session-store.ts` | 修改 | mode 切换适配 + 历史加载时 mode 推导 |
| `web/packages/core/src/stores/chat-store.ts` | 修改 | `projectionToMessage` / `applyPlanningSideEffects` 适配 `mode_change` |
| `web/packages/core/src/components/plan/parse-plan-messages.ts` | 修改 | `planning_enter/exit` → `mode_change` 边界检测 |
| `web/packages/core/src/components/plan/extract-plan-messages.ts` | 修改 | 同上 |
| `web/packages/core/src/components/chat/MessageList.tsx` | 修改 | 规划分隔线和 PlanSummaryCard 触发逻辑适配 |
| `web/apps/web/src/components/studio/skills/SkillsPage.tsx` | 修改 | `entry_type` → `template_id` |

### 测试

| 文件 | 操作 | 说明 |
|------|------|------|
| `tests/test_host_sessions.py` | 修改 | entry_type → template_id，测试 ModeManager 新旧格式兼容、default_mode 落地 |
| `tests/test_server_e2e.py` | 修改 | API 测试 entry_type → template_id |
| `tests/test_orchestrator_chat.py` | 修改 | 删除 skill editor 特判测试、测试 extra_tools 合并、简化 prompt 测试 |

## SQLite template_id 迁移方案

采用双阶段迁移，确保旧 session 数据不丢失：

```python
# index.py _ensure_schema()
def _migrate_entry_type_to_template_id(self):
    """双阶段迁移：entry_type → template_id"""
    # 阶段 1：添加新列
    self._ensure_column("template_id", "TEXT")

    # 阶段 2：回填数据
    # 旧 entry_type 值到新 template_id 的映射
    LEGACY_MAPPING = {
        "skill_editor:import_deliverables": "skill_editor_import_deliverables",
        "skill_editor:import_document": "skill_editor_import_document",
        "skill_editor:extract_from_history": "skill_editor_extract_history",
        "skill_editor:create_from_scratch": "skill_editor_create_scratch",
    }
    for old_val, new_val in LEGACY_MAPPING.items():
        self._db.execute(
            "UPDATE sessions SET template_id = ? WHERE entry_type = ? AND template_id IS NULL",
            (new_val, old_val),
        )
    # 无 entry_type 的旧 session 回填为 "default"
    self._db.execute(
        "UPDATE sessions SET template_id = 'default' WHERE template_id IS NULL",
    )
    self._db.commit()
```

所有读取路径统一使用 `template_id`，不再读 `entry_type`。旧列保留不删（零成本，避免不可逆操作）。

前端 `entry_type_prefix` 查询改为 `template_id_prefix`，SQL LIKE 过滤逻辑不变，只是列名换了。

## Fork/子 agent 工具继承安全方案

当前问题：`ForkToolProvider` 持有全局 registry 引用，子 agent 可能越过父级 mode 的工具限制。

解决方案：`_build_mode_tool_registry` 生成的 `mode_registry` 通过 `ToolCallContext` 传递给 fork provider，子 agent 从 scoped registry 而非全局 registry 构建工具集。

```python
# chat.py
context = ToolCallContext(
    session_id=session_id,
    mode=mode_id,
    mode_registry=mode_registry,  # 新增字段
    ...
)

# fork.py — 子 agent 使用父级 scoped registry
def _build_child_registry(self, context: ToolCallContext) -> ToolRegistry:
    # 从 context 获取已裁剪的 registry，而非 self._full_registry
    return context.mode_registry or self._full_registry
```

## 规划边界识别统一方案

提取公共帮助函数，所有消费者（ModeManager、ContextBuilder、ProjectionBuilder）复用：

```python
# host/sessions/mode_helpers.py (新建)

def is_planning_enter(entry: dict) -> bool:
    """统一的规划进入判断，兼容新旧格式。"""
    kind = entry.get("kind")
    if kind == "planning_enter":
        return True
    if kind == "mode_change":
        return entry.get("data", {}).get("to") == "planning"
    return False

def is_planning_exit(entry: dict) -> bool:
    """统一的规划退出判断，兼容新旧格式。"""
    kind = entry.get("kind")
    if kind == "planning_exit":
        return True
    if kind == "mode_change":
        return entry.get("data", {}).get("from") == "planning"
    return False
```

消费者使用示例：
- `ModeManager.get_mode()` — 用 `is_planning_enter/exit` 替代硬编码 kind 判断
- `context.py build_llm_context()` — 规划段压缩边界用同一套函数
- `projections/builder.py from_history()` — 历史重建用同一套函数
- 前端同理，`parse-plan-messages.ts` 等都用统一的边界检测函数

## mode_change 事件迁移

### 历史事件

```python
# 旧格式
{"kind": "planning_enter", "loop_name": "root"}
{"kind": "planning_exit", "loop_name": "root", "data": {}}

# 新格式
{"kind": "mode_change", "loop_name": "root", "data": {"from": "executing", "to": "planning"}}
{"kind": "mode_change", "loop_name": "root", "data": {"from": "planning", "to": "executing"}}
```

### Projection 事件

```python
# 旧：两种 block type
ContentBlock(type="planning_enter", content="")
ContentBlock(type="planning_exit", content="")

# 新：一种 block type，content 携带方向
ContentBlock(type="mode_change", content={"from": "executing", "to": "planning"})
ContentBlock(type="mode_change", content={"from": "planning", "to": "executing"})
```

### 前端处理

```typescript
// socket.ts — 新逻辑 + 旧格式兼容
function extractModeFromBlocks(blocks: ContentBlock[]): string | null {
  // 新格式
  const modeBlock = blocks.find(b => b.type === "mode_change")
  if (modeBlock) return (modeBlock.content as { to: string }).to

  // 旧格式兼容
  if (blocks.some(b => b.type === "planning_enter")) return "planning"
  if (blocks.some(b => b.type === "planning_exit")) return "executing"

  return null
}
```

## 如何新增场景

### 示例：新增 "数据分析师" 模板 + "research" 模式

**1. 扩展枚举**
```python
class TemplateId(StrEnum):
    ...
    DATA_ANALYST = "data_analyst"

class ModeId(StrEnum):
    ...
    RESEARCH = "research"
```

**2. 定义模式**
```python
MODES[ModeId.RESEARCH] = ModeSpec(
    id=ModeId.RESEARCH,
    title="调研模式",
    tool_filter=ToolFilter(include_names=frozenset({
        "builtin:AskUserQuestion", "file_ops:Read", "file_ops:Grep",
        "skill:SearchSkills", "skill:GetSkillContent",
    })),
    model_override="gpt-5.4",
)
```

**3. 定义模板**
```python
TEMPLATES[TemplateId.DATA_ANALYST] = SessionTemplate(
    id=TemplateId.DATA_ANALYST,
    title="数据分析助手",
    default_mode=ModeId.RESEARCH,
    skill_ids=("analysis/clean_table", "analysis/write_report"),
    prompt="你是企业数据分析助手。优先输出结论、依据、风险和下一步建议。",
)
```

**4. 创建 session 时传 template_id**
```python
engine.create_session(template_id=TemplateId.DATA_ANALYST)
# → 自动预加载技能、写入 mode_change(to=research)
```

**不需要修改 orchestrator、prompt builder、engine 的任何逻辑。**

## 测试策略

- **单元测试**:
  - `ModeManager.get_mode()` 兼容新旧事件格式（纯新、纯旧、混合）
  - `is_planning_enter/exit` 帮助函数覆盖所有格式
  - `ToolFilter` 过滤逻辑 + `extra_tools` 合并
  - `PromptBuilder` 固定顺序拼接
  - `default_mode` 非 executing 时正确写入初始 mode_change
- **集成测试**:
  - session 创建 → 模板加载 → mode 切换 → 工具可见性验证
  - `extract_history` 模板可见 `ListSessions/GetSessionHistory`，`default` 模板不可见
  - fork/子 agent 继承父级 mode_registry，不越权
- **E2E 测试**:
  - REST API `template_id` 参数验证（合法枚举通过，非法值 422）
  - Socket.IO `mode:change` 事件广播 + 前端 mode 状态更新
  - SQLite 迁移：旧 `entry_type` 数据正确回填为 `template_id`
- **回归测试**:
  - 已有 session 的旧历史事件（`planning_enter/exit`）仍能正确解析和渲染
  - 流式事件序列 vs REST 历史回放渲染一致性
  - `build_llm_context` 规划段压缩：旧格式、新格式、混合格式

## engine.py 拆分方案

当前 `engine.py` 为 1014 行，需拆分到 900 行以下。按职责域拆分为：

| 文件 | 职责 | 预估行数 |
|------|------|---------|
| `host/engine.py` | Engine 类核心：`__init__`、`create_session`、`chat`、`switch_mode`、`stop`、属性访问器 | ~500 |
| `host/_engine_skills.py` | 技能相关方法：`search_skills`、`list_skills`、`get_skill`、`list_session_skills`、`get_skill_stats`、`reset_skill_test`、`_skill_search_result`、`_skill_summary`、`_skill_detail`、`_extract_skill_references` | ~200 |
| `host/_engine_helpers.py` | 现有 helpers + 从 engine 迁出的：`_queue_post_chat_tasks`、`_build_plan_summary`、`_remember_session_event_handler`、planning 收尾逻辑 | ~200 |

拆分策略：
- `_engine_skills.py` 作为 mixin 或独立函数模块，Engine 通过 composition 调用
- 现有 `_engine_helpers.py` 已包含 `spawn_fork_agent`、`sync_builtin_skills` 等，扩展接收更多辅助函数
- `_register_builtin_providers` 和 `_create_sandbox_provider` 留在 engine.py（初始化逻辑）

## GitHub Workflow：Python 文件行数检查

新增 `.github/workflows/ci.yml` 中的 `validate-python` job step：

```yaml
      - name: Check Python file line limits
        run: |
          MAX_LINES=900
          FAILED=0
          for f in $(find core/src/ host/src/ server/src/ tui/src/ tests/ -name "*.py"); do
            LINES=$(wc -l < "$f")
            if [ "$LINES" -gt "$MAX_LINES" ]; then
              echo "::error file=$f::$f has $LINES lines (max $MAX_LINES)"
              FAILED=1
            fi
          done
          if [ "$FAILED" -eq 1 ]; then
            echo "::error::Some Python files exceed the $MAX_LINES line limit"
            exit 1
          fi
```

放在 `validate-python` job 的 lint 之后、type check 之前。

## 文档更新

### docs/diagrams/ — D2 架构图更新

需要更新的图表：

| 图表 | 更新内容 |
|------|---------|
| `blade-arch.d2` | Sessions 节点描述从"历史存储 + 上下文构建 + 模式策略"改为"历史存储 + 上下文构建 + SessionTemplate + ModeSpec" |
| `orchestrator.d2` | 移除 ModePolicy/entry_type 节点，新增 SessionTemplate + ModeSpec 数据流 |
| `sessions.d2` | 移除 entry_types，新增 templates.py、mode_helpers.py |
| `flow-chat.d2` | 更新 chat 流程：mode → ModeSpec → mode_registry（单层过滤） |

更新后重新生成 SVG（`d2 input.d2 output.svg`）。

### CLAUDE.md 更新

更新以下章节：
- **当前优先级** → 更新为本周的 Mode + Template 重构
- **架构** → Host 模块描述更新：
  - `sessions/` 描述加入 `SessionTemplate`、`ModeSpec`、`ModeManager`，删除 `ModePolicy`
  - `orchestrator/` 描述更新 prompt 拼装为固定顺序
- **关键约定** → 新增：
  - SessionTemplate ID 和 ModeSpec ID 使用 StrEnum
  - 单个 Python 文件不超过 900 行（CI 强制检查）
  - `mode_change` 事件格式说明

### AGENTS.md 更新

如果存在 `AGENTS.md`，更新 mode/template 相关描述。

### README 更新

如果存在项目根 `README.md`，更新架构概览段落。

## 数据库自动迁移安全方案

### 设计原则

- **只加不删**：新增 `template_id` 列，保留 `entry_type` 列不删
- **幂等**：迁移可重复执行，已迁移的数据不会被重复处理（`WHERE template_id IS NULL`）
- **无锁**：SQLite WAL 模式下 UPDATE 不阻塞读
- **兼容**：读路径优先用 `template_id`，回退到 `entry_type` 映射

### 迁移时机

在 `SessionIndex.__init__` 中（现有 `_ensure_column` 机制同位置）自动执行：

```python
class SessionIndex:
    def __init__(self, db_path: Path):
        self._db = sqlite3.connect(str(db_path))
        self._ensure_schema()

    def _ensure_schema(self):
        # ... 现有建表逻辑 ...

        # 新增：entry_type → template_id 迁移
        self._migrate_entry_type_to_template_id()

    def _migrate_entry_type_to_template_id(self):
        # 1. 确保 template_id 列存在
        self._ensure_column("template_id", "TEXT")

        # 2. 检查是否需要迁移（幂等检查）
        cursor = self._db.execute(
            "SELECT COUNT(*) FROM sessions WHERE template_id IS NULL"
        )
        if cursor.fetchone()[0] == 0:
            return  # 已全部迁移，跳过

        # 3. 回填映射
        LEGACY_MAPPING = {
            "skill_editor:import_deliverables": "skill_editor_import_deliverables",
            "skill_editor:import_document": "skill_editor_import_document",
            "skill_editor:extract_from_history": "skill_editor_extract_history",
            "skill_editor:create_from_scratch": "skill_editor_create_scratch",
        }
        for old_val, new_val in LEGACY_MAPPING.items():
            self._db.execute(
                "UPDATE sessions SET template_id = ? "
                "WHERE entry_type = ? AND template_id IS NULL",
                (new_val, old_val),
            )
        # 4. 所有未映射的行回填为 default
        self._db.execute(
            "UPDATE sessions SET template_id = 'default' WHERE template_id IS NULL"
        )
        self._db.commit()
        logger.info("Migrated entry_type → template_id")
```

### 读取路径

`SessionInfo` 的构造统一读 `template_id` 列：

```python
# 旧
entry_type=row[7]

# 新
template_id=row[NEW_INDEX] or "default"  # NULL safety
```

### 同事开发环境兼容

- 同事拉最新代码后启动，`_ensure_column` + `_migrate_entry_type_to_template_id` 自动执行
- 旧数据自动回填，无需手动操作
- 如果同事仍在旧分支写入 `entry_type`，新代码的读取路径会先查 `template_id`，为 NULL 时回退映射（但这种情况应在合并后消失）

### 生产环境兼容

- 部署新版后首次启动自动迁移
- 迁移是幂等的，多实例并发启动安全（SQLite 事务保护）
- 旧列 `entry_type` 不删除，如需回滚到旧版本数据不会丢失

## 安全考虑

- `TemplateId` / `ModeId` 枚举验证：API 层拒绝非法值，返回 422
- Planning mode 文件写入限制（PLAN.yaml 白名单）保持不变，由 `file_ops.py` 的 `context.mode` 检查实现
- 工具过滤在 `mode_registry` 层完成，LLM 无法看到被过滤的工具 schema
- Fork 子 agent 继承父级 mode_registry，不能越过 mode 限制访问额外工具
