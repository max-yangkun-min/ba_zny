---
name: Skill Registry 探索指南
description: 引导智能体探索技能库，发现和理解可用技能
---

# Skill Registry 探索指南

Skill Registry（技能库）是你获取能力的核心途径。在开始任务前，先探索技能库，了解有哪些技能可以帮助你完成任务。

## 探索工具

### search_skills

搜索技能库，返回匹配技能的 ID、名称和描述。

- `query`：搜索关键词
- `limit`：返回上限，默认 10

### get_skill_content

获取技能的完整文档（SKILL.md）和技能树结构。

- `skill_id`：技能 ID（从 search_skills 结果中获取）

## 探索策略

1. **广度优先**：先用宽泛关键词（如任务的核心领域）搜索，了解技能库覆盖范围
2. **逐步聚焦**：根据初步结果，用更具体的关键词缩小范围
3. **阅读文档**：对匹配度高的技能调用 get_skill_content，理解其能力边界和子技能结构
4. **关注技能树**：get_skill_content 返回的技能树展示了子技能引用关系，帮助理解技能的组合方式
