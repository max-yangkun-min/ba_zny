---
blade_builtin: true
name: Skill Registry 探索指南
description: 当智能体任务自己无法完成用户给的任务时，阅读本技能，引导智能体探索技能库，发现和理解可用技能
---

# Skill Registry 探索指南

Skill Registry（技能库）是你获取能力的核心途径。在开始任务前，先探索技能库，了解有哪些技能可以帮助你完成任务。

## 探索工具

### SearchSkills

搜索技能库，返回匹配技能的 ID、名称、描述、类型和上下文推荐。

- `query`：搜索关键词。**必须使用中文**，技能库中的技能名称和描述均为中文，使用英文搜索会导致匹配失败
- 返回结果包含 `type`（atomic/composite）和 `context`（fork 推荐标记）

### GetSkillContent

获取技能的完整文档（SKILL.md）和技能树结构。

- `skill_name`：技能名称（从 SearchSkills 结果中获取）

## 技能工具

技能可能包含可执行的工具（tools.py）。使用以下工具来发现和执行它们：

### ListSkillTools

列出已下载技能的所有可用工具及其参数 Schema。

- `skill_id`：技能 ID

### RunSkillTool

执行技能中的某个工具。系统会自动注入 `session_dir`。

- `skill_id`：技能 ID
- `tool_name`：工具名称（从 ListSkillTools 结果中获取）
- `args`：传给工具的参数对象

## 探索策略

1. **广度优先**：先用宽泛关键词（如任务的核心领域）搜索，了解技能库覆盖范围
2. **逐步聚焦**：根据初步结果，用更具体的关键词缩小范围
3. **阅读文档**：对匹配度高的技能调用 GetSkillContent，理解其能力边界和子技能结构
4. **关注技能树**：GetSkillContent 返回的技能树展示了子技能引用关系，帮助理解技能的组合方式
5. **使用工具**：如果技能包含 tools.py，用 ListSkillTools 查看可用工具，然后用 RunSkillTool 执行
