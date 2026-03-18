# 技术设计

## 架构概览

本次改动涉及 pi-prototype 的 3 个文件，改变 `get_skill_content` 工具返回给 LLM 的 JSON 字段结构：将 `skill_tree`（纯文本）和 `skill_tree_nodes`（结构化 JSON 数组）合并为单一 `skill_tree` 文本字段。这是有意的接口变更（非等价重构），目的是减少 token 消耗。

## 需要修改的文件清单

### 1. `pi-prototype/src/types.ts`

- 删除 `SkillTreeNode` interface（不再使用）
- 删除 `SkillTreeResult` interface（`buildSkillTree` 直接返回 `string`）

### 2. `pi-prototype/src/skill-tree.ts`

- `buildSkillTree` 返回值从 `Promise<SkillTreeResult>` 改为 `Promise<string>`
  - 空引用时返回空字符串 `""`
  - 有引用时返回 `lines.join("\n")`
- `buildTreeRecursive` 返回值从 `Promise<SkillTreeNode[]>` 改为 `Promise<void>`
  - 移除所有构建 `nodes` 数组的逻辑（`nodes.push()`、`children` 递归收集）
  - 只保留往 `lines` 数组追加文本的逻辑
- `ParsedSkillContent` 中的 `description` 和 `hasMcpTools` 字段移除（仅用于填充已删除的 `SkillTreeNode`）
- 移除 `SkillTreeNode` 和 `SkillTreeResult` 的 import

### 3. `pi-prototype/src/custom-tools.ts`

- `get_skill_content` 工具的 `execute` 函数：
  - **保持并发获取** `getContent` 和 `buildSkillTree`（避免增加延迟）
  - **buildSkillTree 调用包裹 try-catch**：失败时降级为空字符串，不阻断主流程（技能树是辅助索引，不应影响主内容返回）
  - 返回值中移除 `skill_tree_nodes` 字段
  - `skill_tree` 字段：始终返回（保持字段稳定），当树文本非空时拼接为：
    ```
    <system-reminder>
    注意：此技能树基于各子技能在正文中首次被 [[引用]] 的顺序自动生成，
    层级关系和排列顺序可能与技能设计者的原意不完全一致。……
    </system-reminder>

    1 技能A
    1.1 子技能B
    ```
    说明文字用 `<system-reminder>` 包裹，树文本在标签外。
  - 当树文本为空时，返回 `skill_tree: ""`

#### 说明文本

保留 Python 端 `_SKILL_TREE_NOTE` 的完整内容，在 custom-tools.ts 中定义为单一常量 `SKILL_TREE_NOTE`，运行时用 `<system-reminder>` 标签包裹后拼接树文本：

```typescript
const SKILL_TREE_NOTE =
  "注意：此技能树基于各子技能在正文中首次被 [[引用]] 的顺序自动生成，" +
  "层级关系和排列顺序可能与技能设计者的原意不完全一致。" +
  "请结合技能正文内容认真理解每个子技能的实际作用和执行逻辑，" +
  "不要仅凭树状结构推断执行顺序或优先级。" +
  "标记为「已展开」的节点表示该技能已在树的其他位置完整展示过，不再重复展开。"

function formatSkillTree(tree: string): string {
  if (!tree) return ""
  return `<system-reminder>\n${SKILL_TREE_NOTE}\n</system-reminder>\n\n${tree}`
}
```

## 测试策略

- `pnpm build` 验证 TypeScript 编译通过
- 无自动化测试（pi-prototype 当前无测试套件）

## 安全考虑

无安全影响，仅改变 LLM 可见的数据格式。
