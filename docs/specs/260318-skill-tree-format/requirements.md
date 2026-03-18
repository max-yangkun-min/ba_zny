# 需求文档

## 简介

优化 pi-prototype 中 `get_skill_content` 工具返回的技能树格式：将 `skill_tree`（纯文本）和 `skill_tree_nodes`（结构化 JSON 数组）合并为单一字段，并在内容前添加 `<system-reminder>` 说明提示词，降低 token 消耗、提升 LLM 可读性。

## 需求

### 需求 1 - 合并 skill_tree 和 skill_tree_nodes 为单一字段

**用户故事：** 作为 LLM 智能体，我想要接收一个简洁的技能树字段而非两个冗余字段，以便减少上下文占用并更快理解技能结构。

#### 验收标准

1. `get_skill_content` 返回的 JSON 中，`skill_tree` 和 `skill_tree_nodes` 两个字段应被移除，替换为单一的 `skill_tree` 字段
2. 新 `skill_tree` 字段应使用 Markdown 编号列表格式（如 `1 技能A\n1.1 子技能B`），与当前 `tree` 文本格式一致
3. `SkillTreeResult` 类型中的 `nodes: SkillTreeNode[]` 字段应被移除，只保留 `tree: string`
4. `SkillTreeNode` 类型应被删除（不再使用）
5. `buildSkillTree` 函数应只返回 `string`（树文本），不再构建结构化节点

### 需求 2 - 在技能树前添加 system-reminder 提示词

**用户故事：** 作为 LLM 智能体，我想要在技能树信息前看到明确的来源说明，以便正确理解该索引的自动生成性质和使用方式。

#### 验收标准

1. 当 `skill_tree` 字段非空时，说明文字（保留 Python 端 `_SKILL_TREE_NOTE` 的完整内容）应用 `<system-reminder>` 标签包裹，放在树文本之前：
   ```
   <system-reminder>
   注意：此技能树基于各子技能在正文中首次被 [[引用]] 的顺序自动生成，……
   </system-reminder>

   1 技能A
   1.1 子技能B
   ```
2. 树文本本身不在 `<system-reminder>` 标签内
3. 当技能无引用（树为空）时，返回 `skill_tree: ""`（保持字段稳定）
