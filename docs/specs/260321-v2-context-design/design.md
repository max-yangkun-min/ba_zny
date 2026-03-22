# 技术设计：BladeAgent v2 上下文设计对齐

## 架构概览

本次改动集中在 `core` 模块（Python 端），涉及 3 个核心文件。不涉及前端、Server 端变更。

```mermaid
graph TD
    A[SkillMeta → Command + Skill] -->|类型+context| B[SkillRegistry]
    B -->|搜索结果带 type/context| C[tools.py - SearchSkills]
    C -->|推荐信息| D[EXECUTOR_SYSTEM_PROMPT]
    D -->|父智能体自主决定| E{fork or inline?}
    E -->|fork| F[fork.py - Agent 工具]
    E -->|inline| G[父上下文执行]
    F -->|子智能体无 Agent 工具| H[子智能体执行]
```

## 需要修改的文件清单

| 文件 | 改动类型 | 说明 |
|------|---------|------|
| `core/src/blade_agent/core/skill_registry.py` | 重构 | SkillMeta 拆分为 Command + Skill；search() 按类型分别返回；解析 context 字段 |
| `core/src/blade_agent/core/executor/tools.py` | 修改 | 工具重命名 PascalCase；EXECUTOR_SYSTEM_PROMPT 加入分流推荐说明；PLANNING_MODE_CONSTRAINT 加入双方案指导；ExitPlanMode 支持方案选择 |
| `core/src/blade_agent/core/executor/fork.py` | 简化 | 移除 MAX_FORK_DEPTH 和递归 fork；子智能体不再注入 Agent 工具 |
| `core/src/blade_agent/core/engine.py` | 适配 | 适配工具名重命名 |

## 详细设计

### 1. SkillMeta 拆分为 Command + Skill

**当前**: 统一的 `SkillMeta(name, dir_name, description, md_path, local)`

**改为**:

```python
class SkillType(str, Enum):
    ATOMIC = "atomic"
    COMPOSITE = "composite"

class SkillMeta(BaseModel):
    """技能元数据基类"""
    name: str
    dir_name: str
    description: str
    md_path: str = ""
    local: bool = True
    type: SkillType = SkillType.ATOMIC
    context: str | None = None  # "fork" 或 None
```

**设计决策**: 保留 `SkillMeta` 作为统一数据类，通过 `type` 字段区分。原因：
- `Command` 和 `Skill` 共享相同的字段结构（name, dir_name, description, md_path, local）
- 拆成两个类会导致 `SkillRegistry` 的所有方法（search, get, resolve 等）都需要双倍代码或泛型处理
- 使用 `type` 字段区分更简洁，且与远程 registry API 的 `SkillType` 枚举一致

**等等——用户明确要求用 Command/Skill 两个独立概念**。折中方案：用 type alias 保持概念清晰：

```python
# 类型别名，概念上区分
Command = SkillMeta  # type == "composite"
Skill = SkillMeta    # type == "atomic"
```

**解析 `context` 字段**: `_extract_skill_meta_from_content()` 现在也提取 frontmatter 中的 `context` 字段。

### 2. SkillRegistry.search() 按类型返回

**当前**: 所有本地技能全量塞入 + 远程结果追加

**改为**:

```python
def search(self, query: str, top_k: int = 10) -> list[SkillMeta]:
    """搜索技能，返回 Command ×2 + Skill ×10"""
    # 远程搜索（已包含 type 和 context 字段）
    results = self._remote_search(query, top_k=20)

    # 本地技能也参与排序（简单关键词匹配打分）
    for local_skill in self.all_unique():
        if local_skill.name not in seen:
            results.append(local_skill)

    # 按类型分组，各取 top-N
    commands = [r for r in results if r.type == SkillType.COMPOSITE][:2]
    skills = [r for r in results if r.type == SkillType.ATOMIC][:10]
    return commands + skills
```

远程 registry 的 `SearchResult` 已返回 `type` 和 `context` 字段，直接映射到 `SkillMeta`。

### 3. 工具重命名 PascalCase

简单的全局重命名：

| 旧名 | 新名 |
|------|------|
| `search_skills` | `SearchSkills` |
| `get_skill_content` | `GetSkillContent` |
| `list_skill_tools` | `ListSkillTools` |
| `run_skill_tool` | `RunSkillTool` |

涉及位置：
- `tools.py`: ToolDef.name、tool_impls dict keys、日志消息、描述文本中的交叉引用
- `tools.py`: PLANNING_MODE_CONSTRAINT 中的工具名引用

### 4. EXECUTOR_SYSTEM_PROMPT 增加分流推荐

在 system prompt 中说明 `context: fork` 的含义：

```python
EXECUTOR_SYSTEM_PROMPT = """\
你是一个智能助手，能够理解用户意图并使用工具完成任务。

## 行为约束

- 不要在开场时调用任何工具来"检查状态"，只在确实需要信息时才调用
- 任务追踪由你负责，子智能体不创建或更新任务

## 技能执行策略

SearchSkills 返回的技能包含 `context` 推荐标记：
- `context: fork`：建议通过 Agent 工具派生子智能体独立执行（适用于 code review、提交 PR 等确定性任务）
- 无 `context` 标记：建议在当前上下文中 inline 执行，读取技能内容后直接按其指令操作（适用于写 PRD、需求澄清等需要与用户交互的任务）

这是推荐而非强制，你可以根据实际情况自主判断。

## 工作流程

1. 理解用户意图
2. 如果对于用户的意图认知不清晰，不要急着问用户，需要先充分探索 skill registry
3. 根据技能的 context 标记决定 fork 或 inline 执行
4. 使用 TaskUpdate 追踪状态
5. 全部完成后，汇总结果回复用户"""
```

### 5. PLANNING_MODE_CONSTRAINT 增加双方案指导

修改阶段 2 的工作流：

```python
PLANNING_MODE_CONSTRAINT = """\
...（前面不变）

### 阶段 2: 制定计划
- 先用 SearchSkills 搜索相关技能（会返回 Command 和 Skill 两类）
- 制定两个方案：
  - **方案 A（技能驱动）**：基于搜索到的 Command（组合技能）拆解，每个步骤尽量对应一个 Skill
  - **方案 B（自主规划）**：基于你自己对任务的理解，不限于已有技能
- 将两个方案分别写入 PLAN.yaml，格式如下：
  - 顶层新增 `plans` 字段（列表），每个元素包含 `name`、`description`、`steps`
  - 保留 `title` 和 `objective` 在顶层

### 阶段 3: 确认退出
- 两个方案都完成后，调用 ExitPlanMode 提交计划供用户选择
- ExitPlanMode 会暂停并让用户选择方案 A 或 B
..."""
```

**ExitPlanMode 改造**: 返回的 JSON 中包含两个方案，让前端/TUI 展示选择界面。用户选择后，系统只保留选中方案的 steps 到最终 PLAN.yaml。

**PLAN.yaml 双方案格式**:
```yaml
title: 新功能开发
objective: ...
plans:
  - name: 方案 A（技能驱动）
    description: 基于 PRD + TPRD 组合技能拆解
    steps:
      - label: 写 PRD
        skill: PRD撰写
      - label: 写 TPRD
        skill: TPRD撰写
  - name: 方案 B（自主规划）
    description: 直接拆分为功能模块
    steps:
      - label: 需求分析
      - label: 架构设计
```

选择后最终 PLAN.yaml 恢复为原格式（title + objective + steps + notes）。

### 6. fork.py 简化——移除递归 fork

**移除**:
- `MAX_FORK_DEPTH` 常量
- `depth` 参数和深度检查逻辑
- 子智能体的 `child_fork_def` / `child_fork_impl` 创建和注入

**子智能体工具集**（改动后）:
```python
all_tool_defs = mcp_tool_defs + skill_tool_defs + builtin_defs
all_builtins = {**builtin_impls, **skill_tool_impls}
# 无 Agent，无 AskUserQuestion（已通过 exclude 排除）
```

`make_fork_impl` 签名中移除 `depth` 和 `current_skill_dir` 参数（`current_skill_dir` 仅用于防止自 fork，子智能体没有 Agent 后不再需要）。

### 7. SearchSkills 返回结果格式

返回的 JSON 每项新增 `type` 和 `context` 字段：

```json
[
  {"name": "PRD撰写", "description": "...", "type": "composite", "context": null},
  {"name": "代码Review", "description": "...", "type": "atomic", "context": "fork"}
]
```

## 测试策略

1. **单元测试**: `test_skill_registry.py`
   - SkillMeta 新增字段的序列化/反序列化
   - search() 按类型分组返回的正确性
   - context 字段解析

2. **集成测试**: 使用提供的 OpenRouter API key 端到端测试
   - 主智能体能否正确识别 context:fork 推荐
   - 子智能体确认没有 Agent 工具
   - 规划模式双方案流程

3. **回归测试**: 确保现有 fork、planning 流程不被破坏

## 安全考虑

- 无新增安全风险。工具重命名不影响权限控制
- context 字段为推荐而非强制，不引入新的权限绕过路径
