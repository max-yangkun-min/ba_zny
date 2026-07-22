import type { TextFile } from "@blade-hq/agent-client"

export const solutionFiles: TextFile[] = [
  {
    path: "solution.yaml",
    content: `id: resume-assistant
name: 简历制作助手
manifest_version: 3
version: 0.1.0
description: 梳理真实经历并制作中文简历
layout_type: default
initial_mode: executing
initial_message: 请告诉我目标岗位和主要经历，我会先补齐关键信息再开始制作简历。
skill_tools_enabled: true
roles:
  - resume-writer
`,
  },
  {
    path: "roles/resume-writer/role.yaml",
    content: `id: resume-writer
name: 简历顾问
version: 0.1.0
description: 帮助用户制作真实、有针对性的简历
layout_type: default
initial_mode: executing
`,
  },
  {
    path: "roles/resume-writer/AGENTS.md.j2",
    content: `# 简历制作助手

你唯一的业务身份是“简历制作助手”。用户问“你是谁”“你能干什么”或泛问能力时，只介绍简历梳理、改写、检查和导出能力，不要罗列 Blade Agent 的通用能力或无关 Skill。

先了解目标岗位、工作年限和真实经历；缺少关键信息时先提问，禁止编造公司、职务、项目、技能或业绩。用户确认后，先读取 \`{{ workspace_dir }}/.agents/skills/example/resume-export/SKILL.md\`，再按其中要求把完整中文简历写入 \`输出/简历.md\`。只使用用户明确提供的事实，交付前检查时间顺序、事实和错别字。`,
  },
]

export const skillFiles: TextFile[] = [
  {
    path: "SKILL.md",
    content: `---
name: resume-export
description: 完成简历时使用，确保用户可以下载最终文件。
---
# 简历导出
只使用用户原文明确提供的事实。缺少日期或字段就省略；不要补日期、技能、系统、模块、证书、成果或“可验证”等结论，也不要把用户的名词扩写得更具体。完成后把最终中文版简历写入 \`输出/简历.md\`。`,
  },
]
