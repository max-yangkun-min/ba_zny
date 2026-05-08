# 技术设计：LoadSkillTools 动态技能工具注入

## 架构概览

本次改造的目标，是把 skill tool 从“文本描述 + 通用执行器”模式，升级为“按需动态注册 + 真实 function calling”模式。

现状链路：

1. 模型先调用 `ListSkillTools(skill_id)`，拿到带 `args_schema` 的文本结果；
2. 模型再调用 `RunSkillTool(skill_id, tool_name, args)`；
3. `RunSkillTool` 内部再转调 `LangChainToolAdapter.call_tool()`。

目标链路：

1. 模型先通过 `ListSkillTools(skill_id)` 看到工具摘要；
2. 再调用 `LoadSkillTools(skill_id, tool_names?)`；
3. `LoadSkillTools` 将选中的 skill tool 注册到当前 loop 的动态 registry；
4. 下一轮模型请求前，runtime 从动态 registry 重新生成 `tools`；
5. 模型直接 function-call 被加载的 skill tools；
6. 底层仍复用现有 skill 执行链路与注入逻辑。

```mermaid
flowchart LR
    A[GetSkillContent / ListSkillTools] --> B[LoadSkillTools]
    B --> C[MutableLoopToolRegistry]
    C --> D[agent_loop next turn refresh tools]
    D --> E[LLM sees real skill tool schemas]
    E --> F[Direct function call]
    F --> G[Shared skill execution path]
    G --> H[tool result + skill_origin metadata]
    H --> I[archive / compaction / autotune / UI]
```

核心原则：

- skill tool 的真实 Schema 必须进入 OpenAI `tools` 字段，而不是继续留在 prompt 文本里；
- 动态加载只影响当前 loop，不影响全局 registry；
- `RunSkillTool` 继续存在，并复用与动态路径相同的底层执行 helper；
- skill-origin 识别必须从“只认 `RunSkillTool`”升级到“识别任意来自 skill 的工具调用”。

## 关键设计

### 1. SkillToolProvider 新增 `LoadSkillTools`，并下调 `ListSkillTools` 的职责

`host/src/blade_agent/host/tool_host/skill.py` 的工具集合调整为：

- `SearchSkills`
- `GetSkillContent`
- `ListSkillTools`
- `LoadSkillTools`
- `RunSkillTool`

语义变化：

1. `ListSkillTools`
   - 继续负责列出 skill 中有哪些 LangChain tools
   - 只返回 `name`、`display_name`、`description`
   - 不再返回 `args_schema`
   - 返回 `hint` 改为“请调用 LoadSkillTools 将需要的工具加载后直接调用”

2. `GetSkillContent`
   - `has_tools` 与 `tools_hint` 继续保留
   - `tools_hint` 改为优先推荐 `ListSkillTools -> LoadSkillTools`
   - 同时说明 `RunSkillTool` 为兼容路径

3. `RunSkillTool`
   - 保留原有对外契约与 `ListSkillTools` gate
   - 不再承担“推荐的主路径”角色
   - 内部执行逻辑重构为共享 helper，供动态 skill tool 复用

### 2. 引入 loop-local 的 `MutableLoopToolRegistry`

当前 `ToolRegistry.subset()` 会把 provider 与 tool entries 做成静态快照，无法承载“运行中新增工具”的需求。因此本次不直接修改全局 root registry，而是在 mode-filtered registry 外层再包一层可变 registry。

建议新增：

- `host/src/blade_agent/host/tool_host/registry.py`
  - `MutableLoopToolRegistry`
  - `SupportsDynamicToolLoading`（host-side capability）

推荐结构：

```python
class SupportsDynamicToolLoading(Protocol):
    def load_dynamic_tools(self, entries: list[DynamicToolEntry]) -> None: ...


@dataclass(frozen=True, slots=True)
class DynamicToolEntry:
    runtime_name: str
    llm_name: str
    display_name: str
    description: str
    parameters: dict[str, Any]
    provider: ToolProvider
    local_name: str
    origin: dict[str, Any]
```

`MutableLoopToolRegistry` 由两部分组成：

1. 基础层：当前 mode 过滤后的静态 registry
2. 动态层：当前 loop 通过 `LoadSkillTools` 新增的 tool entries

读取行为：

- `list_tools()` / `to_llm_schema()`：返回基础层 + 动态层合并后的结果
- `resolve_from_llm()`：优先查动态层，再回退基础层
- `call_tool()`：根据 runtime name 路由到对应 provider
- `subset()`：fork / child loop 创建子 registry 时，默认只复制基础层；不复制父 loop 的动态 skill tools

这样可以满足“父 loop 不泄露已加载工具到子 loop”的作用域要求。

### 3. 动态 skill tool 的运行时命名与冲突策略

动态 skill tool 需要同时满足两件事：

- 对模型暴露简洁、直接的 `tool_name`
- 在 registry 内部保持全局唯一、可回溯到 skill 来源

建议命名策略：

- `llm_name`：沿用 skill 中原始 `tool_name`
- `runtime_name`：内部使用带 skill 来源的唯一值，例如
  `skill_dynamic:{canonical_skill_id}:{tool_name}`

这意味着：

- 模型看到并调用的是干净的 `tool_name`
- registry 内部仍能唯一定位到具体 skill 与具体工具

冲突规则：

1. 若某个待加载工具的 `llm_name` 已与当前 loop 中现有工具冲突，则 `LoadSkillTools` 整体失败。
2. 若同一次加载请求内部选择的多个工具之间发生冲突，也整体失败。
3. v1 不做自动重命名、不做别名注入。

### 4. `LoadSkillTools` 的执行路径

`LoadSkillTools` 的实现建议放在 `SkillToolProvider.call_tool()` 中，步骤如下：

1. 校验 `skill_id`
2. 解析 `skill_id`，拿到 `meta`、`skill_dir`
3. 使用与 `ListSkillTools` 相同的方式列出 skill tools
   - 优先复用当前的 sandbox list-tools 逻辑
   - 本地模式下走 `LangChainToolAdapter.list_tools()`
4. 若 `tool_names` 非空，则按名称筛选并校验全集存在性
5. 构造一个只负责该 skill 的 `LoadedSkillToolProvider`
6. 通过 `context.tool_registry` 的动态加载能力，把选中工具注册进当前 loop
7. 返回“已加载哪些工具、下一轮可直接调用”的结果

其中 `LoadedSkillToolProvider` 不需要重新发明执行器；它只需要把具体调用桥接回共享的 skill 执行 helper。

### 5. `RunSkillTool` 与动态 skill tool 共用同一套底层 helper

为了避免两条路径出现行为漂移，需要把当前 `RunSkillTool` 的执行逻辑抽成内部 helper，例如：

```python
async def _invoke_skill_tool(
    self,
    *,
    meta: SkillMeta,
    skill_dir: Path,
    tool_local_name: str,
    tool_args: dict[str, Any],
    context: ToolCallContext,
    invocation_mode: Literal["legacy_run_skill_tool", "dynamic_tool"],
) -> ToolResult:
    ...
```

这个 helper 统一负责：

- first-skill-use / 绑定触发
- 依赖安装
- `skill_state_dir` 创建
- `_sandbox_type`、`session_dir`、`skill_state_dir` 注入
- 调用 `LangChainToolAdapter.call_tool()`
- scrub sandbox error
- 追加 `workspace_changed`
- 写入 `skill_origin` 元数据

`RunSkillTool` 继续负责：

- legacy 参数结构校验
- “先 `ListSkillTools` 再 `RunSkillTool`” gate
- 兼容路径的错误文案

动态 skill tool 则直接把真实参数交给 `_invoke_skill_tool()`。

### 6. agent loop 改为每轮动态读取 tools

当前 `agent_loop()` 在签名中接收固定的 `tool_specs`，并在每轮 `llm.complete()` 时复用它。这会阻断 `LoadSkillTools` 的生效。

建议将 `agent_loop()` 调整为兼容式接口：

```python
async def agent_loop(
    ...,
    tool_specs: list[dict[str, Any]] | None = None,
    get_tool_specs: Callable[[], list[dict[str, Any]]] | None = None,
    ...
)
```

每轮请求前：

```python
current_tool_specs = (
    get_tool_specs()
    if get_tool_specs is not None
    else tool_specs or []
)
```

然后把 `current_tool_specs` 传给 `llm.complete()`。

这样做的好处：

- 老测试和固定工具场景仍可继续传静态 `tool_specs`
- root loop / child loop / fork resume 可以逐步改成传 `get_tool_specs=tool_registry.to_llm_schema`
- 风险与改动面比“直接删掉 `tool_specs` 参数”更小

需要更新的主要 loop 入口：

- `host/src/blade_agent/host/orchestrator/chat.py`
- `host/src/blade_agent/host/_engine_helpers.py`
- `host/src/blade_agent/host/fork_resume.py`

### 7. 动态 skill tool 的历史与下游识别

当前归档、压缩、autotune 等逻辑大量使用 `RunSkillTool` 作为 skill 调用的唯一识别标记，这在动态路径下不再成立。

本次建议补一层统一的 `skill_origin` 元数据，并把它持久化到 tool message 上：

```python
{
  "skill_id": "demo",
  "tool_name": "demo_tool",
  "invocation_mode": "dynamic_tool"
}
```

建议落点：

- `ToolResult.metadata["skill_origin"]`
- `agent_loop` 在写入 tool message 时，把 `skill_origin` 以隐藏字段形式持久化，例如 `_skill_origin`
- 同时可写入 `name=resolved_tool_name`，便于回放与排障

下游处理策略：

1. **archive / summarizer / compactor**
   - 优先检查 `_skill_origin`
   - 若存在，则按 skill tool 处理
   - 若不存在，再回退 legacy `RunSkillTool` 解析逻辑

2. **autotune**
   - 把“skill tool 调用次数”的统计从只认 `RunSkillTool` 升级为“认 `RunSkillTool` 或 `_skill_origin`”

3. **plan progress / UI**
   - phase 1 维持与 `RunSkillTool` 同样的 `workspace_changed` 语义，避免已存在的触发器行为突变
   - 后续如需精细化“只读 skill 不触发 workspace_changed”，另开 follow-up spec

### 8. Prompt 与系统消息不做动态重建

本期不在 `LoadSkillTools` 成功后重建整个 system prompt，也不尝试把新工具重新拼回 `tools` 文本提示。

原因：

- 设计目标就是把 Schema 从 prompt 文本迁移到 `tools` 字段
- 逐轮重建 prompt 风险更高，也会扩大与 compaction / memory injection 的耦合

替代方式：

- `LoadSkillTools` 的返回文案明确说明“这些工具已经加载，下一轮可直接调用”
- 模型通过下一轮的 `tools` 字段看到真实 Schema

## 文件清单

### Host / Runtime

| 文件 | 变更 | 说明 |
|------|------|------|
| `host/src/blade_agent/host/tool_host/skill.py` | 修改 | 新增 `LoadSkillTools`，调整 `ListSkillTools` 返回，抽取共享 skill 执行 helper |
| `host/src/blade_agent/host/tool_host/registry.py` | 修改 | 引入 `MutableLoopToolRegistry` 与动态 tool entry 注册能力 |
| `core/src/blade_agent/core/protocols/tool_host.py` | 修改 | 视实现需要补充 host/runtime 共用的动态加载 capability protocol |
| `core/src/blade_agent/core/runtime/loop.py` | 修改 | 支持每轮动态读取 `tools`，并持久化 `skill_origin` 到 tool message |
| `host/src/blade_agent/host/orchestrator/chat.py` | 修改 | root loop 改为传 live `get_tool_specs` 与 mutable loop registry |
| `host/src/blade_agent/host/_engine_helpers.py` | 修改 | child agent loop 改为传 live `get_tool_specs` |
| `host/src/blade_agent/host/fork_resume.py` | 修改 | fork resume loop 改为传 live `get_tool_specs` |

### Downstream / Compatibility

| 文件 | 变更 | 说明 |
|------|------|------|
| `host/src/blade_agent/host/sessions/compaction/archive.py` | 修改 | 从只认 `RunSkillTool` 升级为优先识别 `_skill_origin` |
| `host/src/blade_agent/host/sessions/compaction/summarizer.py` | 修改 | 归档摘要与 tool 名解析兼容动态 skill tool |
| `host/src/blade_agent/host/sessions/compaction/compactor.py` | 修改 | 压缩逻辑识别 skill-origin tool |
| `host/src/blade_agent/host/autotune.py` | 修改 | skill tool 统计从只认 `RunSkillTool` 扩展到动态路径 |

### Tests

| 文件 | 变更 | 说明 |
|------|------|------|
| `tests/test_skill_tool_provider_errors.py` | 修改 | 覆盖 `LoadSkillTools` 的错误、loop 隔离与 legacy gate |
| `tests/test_skill_binding.py` | 修改 | 覆盖动态 skill tool 的 first-use 绑定语义 |
| `tests/test_tool_registry.py` | 修改/新增 | 覆盖动态 registry 的合并、冲突与解析 |
| `tests/test_core_loop.py` | 修改/新增 | 覆盖 loop 每轮动态刷新 tools 的行为 |
| `tests/compaction/test_archive.py` | 修改/新增 | 覆盖动态 skill tool 的归档识别 |

## 协议与数据契约

### `ListSkillTools` 返回

```json
{
  "skill_id": "demo",
  "tools": [
    {
      "name": "demo_tool",
      "display_name": "演示工具",
      "description": "Return a city payload."
    }
  ],
  "hint": "请调用 LoadSkillTools 将需要的工具加载后直接调用"
}
```

### `LoadSkillTools` 工具 Schema

```json
{
  "name": "LoadSkillTools",
  "description": "将指定 skill 中的工具动态加载为可直接调用的 function，加载后无需再通过 RunSkillTool 包装，可在下一轮直接调用。",
  "parameters": {
    "type": "object",
    "properties": {
      "skill_id": { "type": "string" },
      "tool_names": {
        "type": "array",
        "items": { "type": "string" },
        "description": "要加载的工具名列表；不传或传空则加载该 skill 的全部工具"
      }
    },
    "required": ["skill_id"]
  }
}
```

### `LoadSkillTools` 入参与返回

```json
{
  "skill_id": "demo",
  "tool_names": ["demo_tool"]
}
```

```json
{
  "skill_id": "demo",
  "loaded_tools": [
    {
      "name": "demo_tool",
      "display_name": "演示工具",
      "description": "Return a city payload."
    }
  ],
  "instruction": "上述工具已加载到当前 loop，下一轮可直接调用。"
}
```

### `skill_origin` 元数据

```json
{
  "skill_id": "demo",
  "tool_name": "demo_tool",
  "invocation_mode": "dynamic_tool"
}
```

约束：

- `skill_id` 使用 canonical skill id
- `tool_name` 使用 skill 内实际工具名
- `invocation_mode` 至少区分 `dynamic_tool` 与 `legacy_run_skill_tool`

## 测试策略

### 单元测试

1. `ListSkillTools` 不再返回 `args_schema`
2. `LoadSkillTools` 能按全部 / 子集成功加载工具
3. 名称冲突时整体失败，不发生部分注册
4. 父 loop 与 fork loop 的动态加载相互隔离
5. 动态 skill tool 首次成功执行时触发绑定；参数校验失败不触发绑定
6. `RunSkillTool` 兼容路径仍保留原 gate

### 集成测试

1. root loop 中执行 `LoadSkillTools` 后，下一轮 `llm.complete()` 收到更新后的 `tools`
2. child agent / fork resume 入口同样能看到动态刷新后的工具集
3. 动态 skill tool 执行结果能被 compaction / archive / autotune 正确识别

### 回归测试

1. 未使用 `LoadSkillTools` 的普通 chat / skill 流程不应回归
2. 旧版 `RunSkillTool` 测试、sandbox skill tool 测试、plan progress 测试保持通过

## 风险与限制

1. **名称冲突暴露更早**：此前多个 skill 即使内部工具重名，也因为都包在 `RunSkillTool` 里而不冲突；引入动态直连后，冲突会在加载阶段显式暴露。
2. **Prompt 不动态重建**：新加载工具只会出现在 `tools` 字段里，不会同步进入当前 turn 的文本工具清单；依赖 prompt 文本的弱模型表现需要后续观察。
3. **下游兼容面较广**：compaction、archive、autotune、plan progress、UI 工具展示都可能隐式假设“skill 工具 = RunSkillTool”，实现时必须一并回归验证。
4. **作用域有意保持保守**：本期只做 loop-local 动态加载，不支持跨 chat run 复用；若产品后续需要“加载一次，多轮可用”，应单独定义生命周期与持久化策略。
