---
name: develop-skill
description: >-
  当用户要求创建、改造、调试或发布 Blade Skill，或要把稳定的专业流程和工具能力封装成可复用 Skill 时使用；
  仅仅调用现有 Skill 时不要触发。
metadata:
  blade_builtin: true
---

# Skill 开发

把稳定、可重复的专业工作方式封装成智能体可发现的能力。Skill 只保留模型不知道的流程、领域约束和工具契约，避免重复通用常识或平台帮助全文。

## 工作流程

1. 先读现有目录和 `SKILL.md`。内容完整时增量修改，不要清空重写；只有占位模板才从零创建。
2. 新建 Skill 或流程发生实质变化时，用用户的真实业务场景确认触发场景、不适用场景、输入、最终产物和验收方式，不要用抽象分类的选择题代替；写 `SKILL.md` 之前先把梳理结果向用户复述一遍，等他确认或修正。用户只要求局部修改、调试或发布时不重走这轮。
3. 将稳定流程与关键判断写进 `SKILL.md`；长资料放 `references/`，确定性操作放 `scripts/`，交付模板放 `assets/`。
4. 仅在固定计算、复杂解析、外部 API 或批处理确有必要时增加工具；工具接口保持稳定、语义化且 token 友好。
5. 用真实的应触发、不应触发和失败样例验证，再按 `blade hub skill --help` 提供的当前命令测试或发布。

## SKILL.md 契约

- frontmatter 必须包含非空的 `name` 和 `description`；`description` 同时写清能力和触发条件。
- 正文只保留执行顺序、关键判断、输入输出与失败处理，不复制平台帮助全文。
- 所有正文引用都必须存在，不保留占位文本、无关说明或重复资料。
- 新工具统一实现为 MCP stdio server，并用 `mcp.json` 声明 `command`、`args` 和可选 `env`；不要再创建新的 `tools.py`。目录变量、二进制上传和 HTTP 配置见 [MCP 清单](references/mcp.md)。

## 固定流程(flows/*.yaml)

用户说要「工作流」「workflow」，或要求「每次都按这几步跑」「固定下来」「别问我」，或步骤稳定、需要并行提速时，把步骤写成 `flows/<名字>.yaml`，平台按步骤执行，不经模型即兴。格式、限制与 SKILL.md 模板见 [固定流程](references/flows.md)。

- `flows/main.yaml` 存在 = 技能主体是固定流程（商店与 `/` 菜单显示 ⚡ 固定流程）。SKILL.md 按模板改写：保留 description，正文第一句写明调用 `workflow:run`。
- 只固定其中一段时，写 `flows/<名字>.yaml`（不叫 main），在正文对应步骤写「运行流程 `名字`」。
- 开头要用户先选的（语言、周次、对象等）照样能做成固定流程：写成 `inputs`，SKILL.md 写明调用 `workflow:run` 前先问清楚（用户话里已给就不问），再放进 inputs。
- 固定流程运行中不能问用户。用户要在流程中途加「让我确认」时，说明做不到并给替代：加一步自检把问题写进结果；或把这段留在正文里（正文可以问人）。
- 原正文里「不确定就问用户」的地方，改成在提示词里写默认值。

## Skill Editor 场景

当工作区存在 `skill_data/` 时，它是唯一发布产物目录：

- 默认只修改 `skill_data/SKILL.md`；确定性脚本放 `skill_data/scripts/`。确需工具时增加 `skill_data/mcp.json` 和 MCP server，不要另建 Skill 目录。
- `SKILL.md` 的 YAML frontmatter 必须包含非空字符串 `name` 和 `description`。正文按实际需要组织，带行号和校验值的全文须在 Read 的 20,000 字符以内。
- 写入被校验拒绝时，按错误信息修改后重试，不要重复提交相同内容。
- 测试时逐轮回答待测 Skill 当前提出的问题，并验证实际输出，而不是只确认对话能继续。
- 发布前删除占位内容、运行必要脚本，并确认发布组织和发布动作已获用户同意。

## 验证与发布

- 用至少一个应触发和一个不应触发的真实请求检查 description。
- 实际运行新增脚本，并验证失败路径不泄露凭证、不破坏用户文件。
- 检查所有正文引用的文件存在，删除占位内容和无关说明。
- 文件写完后运行 `blade skill validate <skill目录>`，根据 Server 返回的问题修正并重跑，直到明确显示校验通过。Skill Editor 中直接运行 `blade skill validate`，默认校验 `skill_data/`。
- 发布命令与参数以 `blade hub skill --help` 和对应子命令帮助为准，不在 Skill 中复制可能过期的 CLI 手册。
