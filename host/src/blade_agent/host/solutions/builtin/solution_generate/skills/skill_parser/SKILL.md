---
name: skill_parser
description: "解析用户上传的文件或压缩包，提取业务场景，按项目标准生成完整的 Skill 目录结构"
summary: "解析上传文件为 Skill"
---

## 何时使用

当用户上传了文件（单个文件、多个文件、文件夹或 zip 压缩包），并表示「这是一个技能」「帮我把这个做成技能」「解析这个文件」「把里面的代码也搬过去」时，使用本技能。

## 输入要求

- 用户上传内容位于 `solution_name/skills/__pending__/`（或对话附件已落到工作区）。
- 先完整阅读所有文件，理解业务场景；用户没上传的内容不要凭空捏造，需要时先确认。
- 使用通俗业务语言描述技能，避免把实现细节暴露给非技术用户。

## 工作流程

```mermaid
flowchart TD
    A[查看 __pending__ 文件结构] --> B[按类型分类文件]
    B --> C[提取技能信息与步骤]
    C --> D[创建 skills/skill_id 目录]
    D --> E[编写 SKILL.md 并复制 tools/resource/scripts]
    E --> F[验证并清理 __pending__]
    F --> G[向用户说明解析结果]
```

1. **查看上传文件**：`tree -L 3 solution_name/skills/__pending__/` 列出文件类型与结构。
2. **分类文件**：
   - 文档类（`.md`、`.txt` 等）→ 理解业务
   - 代码类（`.py`）→ 合并进 `tools.py`
   - 配置类（`.json`、`.yaml`）→ 进 `resource/`
   - 脚本类（`.sh`、可执行 `.py`）→ 进 `scripts/`
   - 图片、二进制等 → 记入注意事项，提示用户后续处理
3. **阅读并提取**：识别核心功能、目标用户、使用场景、工作步骤。
4. **搭建目录**：`mkdir -p solution_name/skills/<skill_id>/{resource,scripts}`。
5. **编写 SKILL.md**：按 `solution_generate_guide` 中的 SKILL 格式规范输出（含 frontmatter、`## 何时使用`、`## 工作流程` + Mermaid、标准章节名）。
6. **复制 tools.py**：合并业务 `.py`（排除第三方库），加 docstring，顶部 `from __future__ import annotations`。
7. **复制 resource/**：配置类文件保持原名；凭证字段脱敏为空值 + 注释。
8. **复制 scripts/**：可执行脚本 `chmod +x`；绝对路径改相对路径。
9. **验证**：`tree solution_name/skills/<skill_id>/`；`python -c "import ast; ast.parse(open('tools.py').read())"`（若有 tools.py）。
10. **清理**：`rm -rf solution_name/skills/__pending__/`。
11. **确认**：向用户说明技能名、复制的 tools/resource/scripts 列表、跳过项及原因。

## 输出要求

在 `solution_name/skills/<skill_id>/` 下产出：

```
skills/<skill_id>/
├── SKILL.md          # 必需
├── tools.py          # 有 Python 业务代码时
├── resource/         # 有 JSON/YAML 配置时
└── scripts/          # 有可执行脚本时
```

生成的 `SKILL.md` 须符合项目规范（`name` 与目录名 `skill_id` 一致；`description` 单行；`## 工作流程` 含 Mermaid flowchart）。

**skill_id**（文件夹名）：英文、数字、连字符，不含空格。

**SKILL.md 的 `name` 字段**（展示名）：以中文为主，可跟英文关键词，例如 `财报分析 - financial report analysis`。

## 标准 Skill 目录说明

| 文件/目录 | 说明 |
|-----------|------|
| `SKILL.md` | 技能说明书，必需 |
| `tools.py` | 自定义 Python 工具，默认 `__all__ = []` |
| `resource/` | 该技能**私有**资源配置；Solution 级共享资源应放 `solution_name/data/` 或 `resource/` |
| `scripts/` | 供 agent 通过 bash 调用的脚本 |

## 注意事项

- 写入路径必须是 `solution_name/skills/<skill_id>/`，不要写到 `__pending__/` 或其它位置。
- 合并多个 `.py` 时注意 import 重名，按需加别名。
- `resource/*.json` 中识别到的 token、password、secret 须脱敏。
- 用户上传的中文文件名可保持原样，不必强行改拼音。
- 每次只问一个问题，循序渐进。
- `description` 建议 50 字以内，单行书写。
