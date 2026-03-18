# 实施计划

- [ ] 1. 简化 `pi-prototype/src/types.ts`
  - 删除 `SkillTreeNode` interface
  - 删除 `SkillTreeResult` interface
  - _需求：需求 1_

- [ ] 2. 简化 `pi-prototype/src/skill-tree.ts`
  - `buildSkillTree` 返回值改为 `Promise<string>`
  - `buildTreeRecursive` 返回值改为 `Promise<void>`，移除 nodes 构建逻辑
  - `ParsedSkillContent` 移除 `description` 和 `hasMcpTools`（及相关的 normalizeSkillContent 逻辑）
  - 移除不再需要的 import
  - _需求：需求 1_

- [ ] 3. 修改 `pi-prototype/src/custom-tools.ts`
  - 定义 `SKILL_TREE_REMINDER` 和 `SKILL_TREE_NOTE` 常量
  - `get_skill_content` 中 buildSkillTree 调用包裹 try-catch
  - 移除 `skill_tree_nodes` 字段
  - `skill_tree` 字段拼接 system-reminder + note + 树文本
  - 空树时返回 `skill_tree: ""`
  - _需求：需求 1, 需求 2_

- [ ] 4. 验证
  - `pnpm build` 编译通过
  - _需求：需求 1, 需求 2_
