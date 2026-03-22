# 需求文档：BladeAgent v2 上下文设计对齐

## 简介

将 BladeAgent Python 代码与 v2 PRD（260320 上下文设计）完全对齐。PRD 的核心理念是"按任务分型"（方案 E）：需要用户交互的技能 inline 执行，不需要交互的技能 fork 到子智能体。同时严格限制为两层智能体、区分 Command/Skill 两种技能类型、优化搜索策略，并在规划模式支持双方案机制。

## 需求

### 需求 1 - context:fork 分流推荐

**用户故事：** 作为主智能体，我想要在技能元数据中看到 `context: fork` 推荐信息，以便自主决定是通过 Agent 工具 fork 到子智能体执行，还是在当前上下文 inline 执行。

#### 验收标准

1. 技能元数据应该携带 `context` 字段（值为 `"fork"` 或 `None`），从 skill registry 获取
2. 主智能体的 system prompt 应该说明 `context: fork` 的含义：这是一个推荐标记，标注了 `context: fork` 的技能建议通过 Agent 工具 fork 执行，未标注的建议 inline 执行
3. 最终是否 fork 由主智能体自行判断，`context` 字段仅为推荐，不做硬编码强制

### 需求 2 - 子智能体去除 Agent 工具（两层限制）

**用户故事：** 作为系统架构师，我想要子智能体没有 Agent 工具，从而自然地保证最多两层（主 + 子），避免多层传递稀释用户意图。

#### 验收标准

1. 子智能体的工具集应该不包含 Agent（fork）工具
2. 子智能体的工具集应该包含：Read、Edit、Write、Bash、创建更新任务相关工具、ListSkillTools、RunSkillTool
3. 子智能体的工具集应该不包含 AskUserQuestion
4. 移除 `MAX_FORK_DEPTH` 深度计数机制——子智能体没有 Agent 工具即可保证两层，无需额外计数

### 需求 3 - Command 与 Skill 类型区分

**用户故事：** 作为智能体系统，我想要将技能分为 Command（组合技能，纯文本）和 Skill（原子技能，文件夹）两种独立概念，以便在搜索、展示和执行时采用不同策略。

#### 验收标准

1. 引入 `Command` 和 `Skill` 两个独立的数据模型，取代统一的 `SkillMeta`
2. 从远程 skill registry 获取的数据应该根据 API 返回的 `type` 字段区分为 Command 或 Skill
3. 本地技能扫描时应该根据目录结构或文件类型推断类型
4. SearchSkills 返回结果应该明确标注每项的类型

### 需求 4 - 工具命名规范化（PascalCase）

**用户故事：** 作为 LLM 调用工具的消费者，我想要工具名称使用 PascalCase 命名（与 PRD 一致），以便与 Claude Code 等主流框架的命名风格对齐。

#### 验收标准

1. `list_skill_tools` → `ListSkillTools`
2. `run_skill_tool` → `RunSkillTool`
3. `search_skills` → `SearchSkills`
4. `get_skill_content` → `GetSkillContent`
5. 所有引用这些工具名的代码（system prompt、日志、注释等）应该同步更新

### 需求 5 - 规划模式双方案机制

**用户故事：** 作为用户，我想要在规划模式中看到两个方案（基于组合技能的方案 + 智能体自主方案），以便选择最适合的执行路径。

#### 验收标准

1. 当进入规划模式时，PLANNING_MODE_CONSTRAINT 应该指导智能体产出两个方案
2. 方案 1 应该基于搜索到的 Command，拆解到 Skill 级别
3. 方案 2 应该基于智能体自身理解
4. ExitPlanMode 应该让用户选择方案后定稿 PLAN.yaml
5. PLAN.yaml 只保存用户选择的方案

### 需求 6 - SearchSkills 返回策略优化

**用户故事：** 作为智能体，我想要 SearchSkills 按类型返回精选候选集（Command ×2 + Skill ×10），以便在规划和执行时获得清晰的候选面。

#### 验收标准

1. SearchSkills 应该按类型分别返回结果：最多 2 个 Command + 最多 10 个 Skill
2. 不再将所有本地技能全量塞入结果
3. 本地技能应该参与语义搜索排序，与远程技能统一排序
