# 技术设计

## 架构概览

两个独立功能，分别修改不同组件。

### 需求 1：禁止空对话时新建

**原理**：利用 session-store 中已有的 `_freshSessions` 集合判断当前 session 是否为刚创建未使用的空会话。

**修改文件**：
- `web/packages/core/src/stores/session-store.ts` — 导出 `isSessionEmpty` selector
- `web/apps/web/src/components/session/SessionDropdown.tsx` — 新建按钮增加 disabled 判断

**实现细节**：
- `_freshSessions` 集合已经精确追踪"刚创建、还没加载过历史的 session"。当 session 创建时加入，当 `setActiveSession` 加载历史后移除（若有消息），因此不会误判"正在加载历史"的 session
- 新增 selector `isSessionEmpty(sessionId)`：`_freshSessions.has(sessionId)` — 简洁且准确
- 禁用条件：`creating || isCurrentSessionEmpty`
- 两处新建按钮（顶部 + 按钮、下拉菜单内按钮）都要禁用
- 不需要复杂的消息过滤逻辑，`_freshSessions` 已经是正确的判定源

### 需求 2：Slash Skill Mention（Tiptap 插件）

**原理**：参照 `FileMention` 扩展，创建 `SkillMention` Tiptap 扩展，使用 Tiptap 的 suggestion 插件机制实现 `/` 触发、菜单渲染、药丸插入。

```mermaid
graph LR
  A["用户输入 /"] --> B["Tiptap suggestion 插件触发"]
  B --> C["suggestion items() 回调"]
  C --> D{"query 为空?"}
  D -->|是| E["返回本地 skills<br/>(listSkills API 缓存)"]
  D -->|否| F["调用 searchSkills API<br/>(语义搜索 registry)"]
  E --> G["SkillCompletionMenu 渲染"]
  F --> G
  G --> H["用户选中 skill"]
  H --> I["插入 skillMention 药丸节点"]
  I --> J["发送时序列化为 /skillName"]
  J --> K["transformSlashCommand 转换<br/>→ 请使用 X skill 完成任务"]
```

**新增文件**：
- `web/packages/core/src/components/chat/extensions/skill-mention.ts` — Tiptap SkillMention 扩展
- `web/packages/core/src/components/chat/SkillCompletionMenu.tsx` — Skill 选择菜单组件

**修改文件**：
- `web/packages/core/src/components/chat/ChatInput.tsx` — 注册 SkillMention 扩展，移除旧 slash 命令逻辑，更新 serializeEditorContent 和发送逻辑
- `web/packages/core/src/lib/chat.ts` — 保留 `transformSlashCommand`，调整为支持消息中任意位置的 `/skillName`

**删除文件**：
- 旧 slash 命令菜单组件文件 — 被 SkillCompletionMenu 替代

## 技术方案详细设计

### SkillMention Tiptap 扩展 (`skill-mention.ts`)

参照 `FileMention` 实现：

```typescript
export const skillMentionSuggestionKey = new PluginKey("skillMentionSuggestion")

export interface SkillMentionAttrs {
  name: string
  description: string
}

export const SkillMention = Mention.extend({
  name: "skillMention",
  addOptions() {
    return {
      ...parentOptions,
      HTMLAttributes: { class: "skill-mention-pill" },
      deleteTriggerWithBackspace: true,
      suggestion: {
        char: "/",
        pluginKey: skillMentionSuggestionKey,
        // allowSpaces: false — 默认行为，不允许空格，确保 /path 等不会持续匹配
      },
      renderText: ({ node }) => `/${node.attrs.name}`,
      renderHTML: ({ node }) => [
        "span",
        { class: "skill-mention-pill", "data-name": node.attrs.name },
        node.attrs.name,
      ],
    }
  },
  addAttributes() {
    return {
      name: { default: "", parseHTML/renderHTML... },
      description: { default: "", parseHTML/renderHTML... },
    }
  },
})
```

关键配置：
- `char: "/"` — 触发字符
- Tiptap mention suggestion 默认行为：在空格或行首后输入 `/` 触发，连续输入无空格字符作为 query，遇到空格自动关闭。这自然避免了 `/path/to/file` 等误触发（因为 `/` 后跟的内容含 `/` 时 suggestion 已经关闭）
- `deleteTriggerWithBackspace: true` — 退格可删除药丸

### SkillCompletionMenu 组件

**数据获取策略**：所有数据获取在 suggestion 的 `items()` 回调中完成（与 FileMention 模式一致），菜单组件只负责展示和键盘交互。

```typescript
// 在 ChatInput 中配置 suggestion items
items: async ({ query }) => {
  if (!query) {
    // 空 query：返回 listSkills() 缓存的所有 skills
    const cached = queryClient.getQueryData<SkillSummary[]>(["skills"])
    return cached ?? await listSkills()
  }
  // 非空 query：先本地过滤，同时发起远端搜索
  const local = queryClient.getQueryData<SkillSummary[]>(["skills"]) ?? []
  const localMatches = filterSkills(local, query)
  try {
    const remoteResults = await searchSkills(query, 10)
    // 合并：本地匹配优先，远端结果去重后追加
    return deduplicateByName([...localMatches, ...remoteResults])
  } catch {
    // 远端失败时 fallback 到本地过滤结果
    return localMatches
  }
}
```

**类型统一**：菜单使用共同的最小接口 `{ name: string; description: string; local?: boolean }` 渲染，`SkillSummary` 和 `SkillSearchResult` 都满足此接口。

**菜单组件**：
- 与 `FileCompletionMenu` 结构一致：`forwardRef` + `useImperativeHandle` 暴露 `onKeyDown`
- 支持 ArrowUp/Down、Enter 选中、Escape 关闭
- 显示 skill name（带 `/` 前缀）+ description
- 本地 skill 和远端 skill 无视觉区分（都是可用的）

### ChatInput 变更

1. **注册 SkillMention 扩展**：在 `useEditor` 的 extensions 数组中添加 `SkillMention.configure({...})`

2. **移除旧 slash 逻辑**：
   - 删除 `slashMatch`、`showMenu`、`filteredSkills` 相关 state
   - 删除 `activeSkill` state
   - 删除 `handleSelectSkill`
   - 删除旧 slash 命令菜单渲染
   - 删除 keydown 中的 slash 菜单处理代码

3. **键盘优先级**：
   - 在 `keydown` handler 中，同时检查 `fileMentionSuggestionKey` 和 `skillMentionSuggestionKey` 的 active 状态
   - 任一 suggestion 激活时，`Enter` 不触发发送，交给 Tiptap suggestion 插件处理
   - 优先级顺序：file suggestion active → skill suggestion active → 默认发送

4. **序列化**：在 `serializeEditorContent` 中处理 `skillMention` 节点：
   ```typescript
   if (node.type === "skillMention") {
     return `/${node.attrs?.name ?? ""}`
   }
   ```

5. **发送逻辑**：保留 `transformSlashCommand` 语义。在发送时检测序列化文本是否包含 `/skillName` 模式，提取 skill 名称后调用 `transformSlashCommand` 转换为 `请使用 X skill 完成任务\n{剩余文本}`。这保持了与后端/LLM 的兼容性。

   具体实现：遍历 editor JSON 检查是否存在 `skillMention` 节点，若存在则提取第一个 skill name 作为 activeSkill 进行转换。

### Skill 药丸样式

在 EditorContent 的 class 中添加 `skill-mention-pill` 样式，与 `file-mention-pill` 风格一致但使用不同色调：

```
[&_.skill-mention-pill]:inline-flex
[&_.skill-mention-pill]:items-center
[&_.skill-mention-pill]:rounded-full
[&_.skill-mention-pill]:bg-[hsl(var(--primary)/0.15)]
[&_.skill-mention-pill]:px-2
[&_.skill-mention-pill]:py-0.5
[&_.skill-mention-pill]:font-medium
[&_.skill-mention-pill]:text-[hsl(var(--primary))]
[&_.skill-mention-pill]:select-none
[&_.skill-mention-pill]:whitespace-nowrap
```

### 草稿恢复

`rewindDraft` 恢复仍然插入纯文本，不会把 `/skillName` 反序列化为 mention 节点。这是可接受的行为——草稿恢复是低频场景，用户可以手动重新输入 `/` 触发 skill 选择。

## 测试策略

- 手动验证：空对话（新建后未发消息）禁用新建按钮
- 手动验证：发送消息后恢复新建按钮
- 手动验证：切换到已有消息的 session 后新建按钮可用
- 手动验证：`/` 触发 skill 菜单、键盘导航、选中插入药丸、退格删除
- 手动验证：空 query 显示本地 skills，输入字符后显示搜索结果
- 手动验证：远端搜索失败时 fallback 到本地过滤
- 手动验证：发送含 skill 药丸的消息，确认转换为正确的自然语言指令
- TypeScript 类型检查通过
- Biome lint 通过

## 安全考虑

- suggestion items 回调天然有 debounce（Tiptap suggestion 在每次输入变化时调用，但上一次的 Promise 会被新调用覆盖，不存在请求乱序问题）
- Skill 名称在 DOM 中使用 data attribute 存储，Tiptap 默认转义 HTML
