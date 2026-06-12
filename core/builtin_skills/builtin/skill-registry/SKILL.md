---
blade_builtin: true
name: Skill Registry 探索指南
description: 当智能体任务自己无法完成用户给的任务时，阅读本技能，引导智能体探索技能库，发现和理解可用技能
---

# Skill Registry 探索指南

Skill Registry（技能库）是你获取能力的核心途径。在开始任务前，先探索技能库，了解有哪些技能可以帮助你完成任务。

## 探索命令（Blade CLI）

技能的发现、读取、工具执行全部通过沙盒里的 `blade skill` 命令完成：

### blade skill search

```bash
blade skill search "<关键词>" [--limit N]
```

搜索技能库，返回匹配技能的 ID、名称和描述。支持多个关键词、空格分隔的模糊搜索——关键词写宽松些、多写几个相关词更容易命中，搜不到再放宽重试。**关键词必须使用中文**，技能库中的技能名称和描述均为中文，使用英文搜索会导致匹配失败。

### blade skill use

```bash
blade skill use <skill_id 或关键词>
```

一步返回技能的完整文档（SKILL.md）、技能树结构和工具清单（含参数签名）。找不到精确 ID 时会自动按关键词搜索，多个候选时返回 candidates 列表。

### blade skill run

```bash
blade skill run <skill_id> <tool_name> --args '<json>'
```

执行技能中的工具（tools.py），系统会自动注入 `session_dir`。首次执行包含依赖安装，必须为 Bash 设置充足的 timeout（建议 ≥ 600 秒）。

## 探索策略

1. **广度优先**：先用宽泛关键词（如任务的核心领域）搜索，了解技能库覆盖范围
2. **逐步聚焦**：根据初步结果，用更具体的关键词缩小范围
3. **阅读文档**：对匹配度高的技能执行 `blade skill use`，理解其能力边界和子技能结构
4. **关注技能树**：`blade skill use` 返回的技能树展示了子技能引用关系，帮助理解技能的组合方式
5. **使用工具**：如果技能包含 tools.py，按 `blade skill use` 输出的签名用 `blade skill run` 执行
